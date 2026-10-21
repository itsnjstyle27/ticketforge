import { describe, expect, it } from "vitest";
import { AppError } from "../../src/errors.js";
import { db, isDeadlock } from "../../src/infra/db.js";
import { confirmBooking } from "../../src/modules/booking/confirm.service.js";
import { acquireHold } from "../../src/modules/inventory/hold.service.js";
import { sweepExpiredHolds } from "../../src/worker/jobs/hold-sweeper.js";
import { createUsers, holdAndCheckout, mockGateway, seedSchedule } from "../factories.js";
import { assertInvariants } from "./invariants.js";

describe("payment confirmation under concurrency", () => {
  it("confirms exactly once when the client callback, webhook and reconciler arrive together", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 10 });
    const [userId] = await createUsers(1);
    const { checkout } = await holdAndCheckout({ scheduleId, seatIds: [seatIds[0]!, seatIds[1]!], userId: userId! });
    const { payment } = await (await mockGateway()).simulatePayment(checkout.gatewayOrderId, "success");

    const call = (source: "client" | "webhook" | "reconciler") => confirmBooking({ gatewayOrderId: checkout.gatewayOrderId, gatewayPaymentId: payment.id, source });
    const results = await Promise.all([call("client"), call("webhook"), call("reconciler"), call("webhook"), call("client")]);

    // The lock winner does the work; everyone else blocks, re-reads CONFIRMED and replays.
    expect(results.filter((r) => r.outcome === "confirmed")).toHaveLength(1);
    expect(results.filter((r) => r.outcome === "replayed")).toHaveLength(4);
    expect(new Set(results.map((r) => r.bookingId.toString())).size).toBe(1);
    // Two tickets, not ten.
    expect(await db.ticket.count({ where: { bookingId: results[0]!.bookingId } })).toBe(2);
    expect(await db.seatInventory.count({ where: { scheduleId, status: "SOLD" } })).toBe(2);
    await assertInvariants(scheduleId);
  });

  it("never keeps money without seats when payments race expiry, the sweeper and new buyers", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 3, seatsPerRow: 20 });
    const buyers = await createUsers(30);
    const rivals = await createUsers(30);
    const gateway = await mockGateway();
    const pairs = buyers.map((_, i) => [seatIds[i * 2]!, seatIds[i * 2 + 1]!]);

    // 30 buyers hold, open checkout and pay...
    const paid = [];
    for (const [i, userId] of buyers.entries()) {
      const { checkout } = await holdAndCheckout({ scheduleId, seatIds: pairs[i]!, userId });
      const { payment } = await gateway.simulatePayment(checkout.gatewayOrderId, "success");
      paid.push({ orderId: checkout.gatewayOrderId, paymentId: payment.id, bookingId: BigInt(checkout.bookingId) });
    }
    // ...but every hold expires before the confirmation lands.
    await db.$transaction([
      db.$executeRaw`UPDATE seat_hold SET expires_at = now() - interval '1 second' WHERE schedule_id = ${scheduleId}`,
      db.$executeRaw`UPDATE seat_inventory SET held_until = now() - interval '1 second' WHERE schedule_id = ${scheduleId} AND status = 'HELD'`,
    ]);

    // Confirmations race the sweeper and rivals reclaiming the same seats inline.
    const results = await Promise.allSettled([
      ...paid.map((p) => confirmBooking({ gatewayOrderId: p.orderId, gatewayPaymentId: p.paymentId, source: "webhook" })),
      ...rivals.map((userId, i) => acquireHold({ scheduleId, seatIds: pairs[i]!, userId })),
      sweepExpiredHolds(),
      sweepExpiredHolds(),
      sweepExpiredHolds(),
    ]);

    expect(results.filter((r) => r.status === "rejected" && isDeadlock(r.reason)), "lock ordering is broken somewhere").toHaveLength(0);
    for (const r of results) {
      // Allowed failures: 409 (a rival lost a seat) and 402 (payment refunded because its seats were gone).
      if (r.status === "rejected") expect([402, 409]).toContain((r.reason as AppError).statusCode);
    }

    // Every paid booking is EITHER confirmed with all its seats sold to it, OR failed with a full
    // refund requested. Never both, never neither.
    for (const p of paid) {
      const booking = await db.booking.findUniqueOrThrow({ where: { id: p.bookingId }, include: { items: { include: { inventory: true } }, refunds: true } });
      if (booking.status === "CONFIRMED") {
        expect(booking.items.every((i) => i.inventory?.status === "SOLD")).toBe(true);
        expect(booking.refunds).toHaveLength(0);
      } else {
        expect(booking.status).toBe("FAILED");
        expect(booking.refunds).toHaveLength(1);
        expect(booking.refunds[0]!.amountMinor).toBe(booking.totalMinor);
      }
    }
    await assertInvariants(scheduleId);
  });

  it("refunds a second payment for a booking that is already paid (two tabs, two orders)", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 10 });
    const [userId] = await createUsers(1);
    const gateway = await mockGateway();
    const { checkout } = await holdAndCheckout({ scheduleId, seatIds: [seatIds[0]!], userId: userId! });
    // A second gateway order for the same booking, as a second tab would have opened.
    const second = await gateway.createOrder({ amountMinor: checkout.totalMinor, currency: "INR", receipt: checkout.reference });
    await db.payment.create({ data: { bookingId: BigInt(checkout.bookingId), provider: "MOCK", gatewayOrderId: second.orderId, amountMinor: checkout.totalMinor } });

    const a = await gateway.simulatePayment(checkout.gatewayOrderId, "success");
    const b = await gateway.simulatePayment(second.orderId, "success");
    const [ra, rb] = await Promise.all([
      confirmBooking({ gatewayOrderId: checkout.gatewayOrderId, gatewayPaymentId: a.payment.id, source: "client" }),
      confirmBooking({ gatewayOrderId: second.orderId, gatewayPaymentId: b.payment.id, source: "client" }),
    ]);

    expect([ra.outcome, rb.outcome].sort()).toEqual(["confirmed", "duplicate_refunded"]);
    const refunds = await db.refund.findMany({ where: { bookingId: BigInt(checkout.bookingId) } });
    expect(refunds).toHaveLength(1);
    expect(refunds[0]!.amountMinor).toBe(checkout.totalMinor);
    expect(await db.ticket.count({ where: { bookingId: BigInt(checkout.bookingId) } })).toBe(1);
    await assertInvariants(scheduleId);
  });

  it("rejects nothing but expected outcomes when 50 users pay for overlapping seats", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 10 });
    const users = await createUsers(50);
    const gateway = await mockGateway();

    const flows = await Promise.allSettled(
      users.map(async (userId, i) => {
        const { checkout } = await holdAndCheckout({ scheduleId, seatIds: [seatIds[i % 5]!, seatIds[(i + 1) % 5]!], userId });
        const { payment } = await gateway.simulatePayment(checkout.gatewayOrderId, "success");
        return confirmBooking({ gatewayOrderId: checkout.gatewayOrderId, gatewayPaymentId: payment.id, source: "client" });
      }),
    );
    for (const r of flows) if (r.status === "rejected") expect(r.reason).toBeInstanceOf(AppError);
    const confirmed = flows.filter((r) => r.status === "fulfilled").length;
    const sold = await db.seatInventory.count({ where: { scheduleId, status: "SOLD" } });
    expect(sold).toBe(confirmed * 2);
    expect(sold).toBeLessThanOrEqual(5);
    await assertInvariants(scheduleId);
  });
});
