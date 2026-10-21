import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { db } from "../../src/infra/db.js";
import { setGatewayForTests } from "../../src/modules/payment/gateway.js";
import { reconcilePayments } from "../../src/worker/jobs/reconciler.js";
import { sweepExpiredHolds } from "../../src/worker/jobs/hold-sweeper.js";
import { bearer, createUser, drainOutbox, holdAndCheckout, idemKey, mockGateway, seedSchedule, testApp } from "../factories.js";

type TestUser = { id: bigint; role: "USER" | "ADMIN"; emailVerifiedAt: Date | null };

describe("booking, payment and refunds", () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await testApp();
  });
  afterAll(async () => {
    await app.close();
  });
  afterEach(() => setGatewayForTests("MOCK", undefined));

  const api = async (user: TestUser, method: "GET" | "POST" | "DELETE", url: string, payload?: object, extra: Record<string, string> = {}) =>
    app.inject({ method, url: `/api/v1${url}`, headers: { ...(await bearer(user)), ...extra }, ...(payload ? { payload } : {}) });

  async function holdViaApi(user: TestUser, scheduleId: bigint, seatIds: bigint[]) {
    const res = await api(user, "POST", "/holds", { scheduleId: scheduleId.toString(), seatIds: seatIds.map(String) }, { "idempotency-key": idemKey() });
    expect(res.statusCode).toBe(201);
    return res.json() as { holdId: string; totalMinor: number };
  }

  async function checkoutViaApi(user: TestUser, holdId: string) {
    const res = await api(user, "POST", "/bookings", { holdId }, { "idempotency-key": idemKey() });
    expect(res.statusCode).toBe(201);
    return res.json() as { bookingId: string; gatewayOrderId: string; totalMinor: number; provider: string; reference: string };
  }

  async function payViaMockSheet(user: TestUser, orderId: string, outcome: "success" | "failure" = "success") {
    const res = await api(user, "POST", `/mock-gateway/orders/${orderId}/pay`, { outcome });
    expect(res.statusCode).toBe(200);
    return res.json() as { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string | null };
  }

  it("takes a booking end to end: hold, checkout, pay, verify, tickets", async () => {
    const { scheduleId, seatIds, priceMinor } = await seedSchedule({ rows: 1, seatsPerRow: 10 });
    const user = await createUser();
    const hold = await holdViaApi(user, scheduleId, [seatIds[2]!, seatIds[3]!]);
    const checkout = await checkoutViaApi(user, hold.holdId);
    expect(checkout).toMatchObject({ provider: "mock", totalMinor: priceMinor * 2 });
    expect(checkout.reference).toMatch(/^TF-[2-9A-HJ-NP-Z]{5}-[2-9A-HJ-NP-Z]{5}$/);

    const paid = await payViaMockSheet(user, checkout.gatewayOrderId);
    const verify = await api(user, "POST", "/payments/verify", paid);
    expect(verify.statusCode).toBe(200);
    expect(verify.json()).toMatchObject({ bookingId: checkout.bookingId, status: "CONFIRMED" });

    const detail = (await api(user, "GET", `/bookings/${checkout.bookingId}`)).json();
    expect(detail.status).toBe("CONFIRMED");
    expect(detail.tickets).toHaveLength(2);
    expect(detail.tickets.every((t: { qrPayload: string }) => t.qrPayload.startsWith("v1."))).toBe(true);
    expect(detail.refundQuote).toMatchObject({ allowed: true, ratio: 1 });
    expect(await db.seatInventory.count({ where: { scheduleId, status: "SOLD" } })).toBe(2);
    expect(await db.outboxEvent.count({ where: { eventType: "booking.confirmed" } })).toBe(1);

    // Replaying the verify call (double click, retry after a dropped response) changes nothing.
    const replay = await api(user, "POST", "/payments/verify", paid);
    expect(replay.statusCode).toBe(200);
    expect(await db.ticket.count()).toBe(2);
  });

  it("returns the same booking and the same open order when Pay is pressed twice", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    const user = await createUser();
    const hold = await holdViaApi(user, scheduleId, [seatIds[0]!]);
    const [a, b] = await Promise.all([checkoutViaApi(user, hold.holdId), checkoutViaApi(user, hold.holdId)]);
    expect(a.bookingId).toBe(b.bookingId);
    expect(await db.booking.count()).toBe(1);
    const again = await checkoutViaApi(user, hold.holdId);
    expect(again.bookingId).toBe(a.bookingId);
  });

  it("never trusts the browser: forged signatures and other people's orders are refused", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    const user = await createUser();
    const stranger = await createUser();
    const checkout = await checkoutViaApi(user, (await holdViaApi(user, scheduleId, [seatIds[0]!])).holdId);
    const paid = await payViaMockSheet(user, checkout.gatewayOrderId);

    const forged = await api(user, "POST", "/payments/verify", { ...paid, razorpay_signature: "0".repeat(64) });
    expect(forged.statusCode).toBe(401);
    const someoneElses = await api(stranger, "POST", "/payments/verify", paid);
    expect(someoneElses.statusCode).toBe(404);
    expect(await db.seatInventory.count({ where: { scheduleId, status: "SOLD" } })).toBe(0);
  });

  it("confirms from the webhook alone when the browser never calls back, and ignores duplicates", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    const user = await createUser();
    const { checkout } = await holdAndCheckout({ scheduleId, seatIds: [seatIds[0]!], userId: user.id });
    const gateway = await mockGateway();
    const { payment } = await gateway.simulatePayment(checkout.gatewayOrderId, "success");
    const hook = gateway.buildWebhook(payment);
    const deliver = (signature = hook.signature, eventId = hook.eventId) =>
      app.inject({ method: "POST", url: "/api/v1/webhooks/mock", headers: { "content-type": "application/json", "x-razorpay-signature": signature, "x-razorpay-event-id": eventId }, payload: hook.body });

    const forged = await deliver("f".repeat(64));
    expect(forged.statusCode).toBe(400);
    expect((await db.booking.findFirstOrThrow()).status).toBe("PENDING_PAYMENT");

    const first = await deliver();
    expect(first.json().status).toBe("ok");
    expect((await db.booking.findFirstOrThrow()).status).toBe("CONFIRMED");
    const duplicate = await deliver();
    expect(duplicate.json().status).toBe("duplicate");
    expect(await db.ticket.count()).toBe(1);
  });

  it("refuses a capture whose amount does not match, and refunds it", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    const user = await createUser();
    const { checkout } = await holdAndCheckout({ scheduleId, seatIds: [seatIds[0]!], userId: user.id });
    const real = await mockGateway();
    const { payment, signature } = await real.simulatePayment(checkout.gatewayOrderId, "success");
    // The gateway's own record says one rupee was paid (dev-tools tampering, or a gateway bug).
    setGatewayForTests("MOCK", Object.assign(Object.create(real), { fetchPayment: async () => ({ ...payment, amountMinor: 100 }) }));

    const res = await api(user, "POST", "/payments/verify", { razorpay_order_id: checkout.gatewayOrderId, razorpay_payment_id: payment.id, razorpay_signature: signature });
    expect(res.statusCode).toBe(402);
    const booking = await db.booking.findFirstOrThrow({ include: { refunds: true } });
    expect(booking.status).toBe("FAILED");
    expect(booking.refunds).toHaveLength(1);
    expect(await db.seatInventory.count({ where: { scheduleId, status: "SOLD" } })).toBe(0);
    expect(await db.seatInventory.count({ where: { scheduleId, status: "AVAILABLE" } })).toBe(5);
  });

  it("lets the customer retry after a declined card within the same checkout", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    const user = await createUser();
    const checkout = await checkoutViaApi(user, (await holdViaApi(user, scheduleId, [seatIds[0]!])).holdId);
    const declined = await payViaMockSheet(user, checkout.gatewayOrderId, "failure");
    expect(declined.razorpay_signature).toBeNull();
    expect((await db.booking.findFirstOrThrow()).status).toBe("PENDING_PAYMENT");
    const paid = await payViaMockSheet(user, checkout.gatewayOrderId, "success");
    expect((await api(user, "POST", "/payments/verify", paid)).json().status).toBe("CONFIRMED");
  });

  it("auto-refunds a payment whose seats were reclaimed after the hold expired", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    const late = await createUser();
    const rival = await createUser();
    const checkout = await checkoutViaApi(late, (await holdViaApi(late, scheduleId, [seatIds[0]!])).holdId);
    const paid = await payViaMockSheet(late, checkout.gatewayOrderId);
    // The hold lapses and another buyer takes the seat before the late payer's confirmation lands.
    await db.$executeRaw`UPDATE seat_hold SET expires_at = now() - interval '1 second'`;
    await db.$executeRaw`UPDATE seat_inventory SET held_until = now() - interval '1 second' WHERE status = 'HELD'`;
    await holdViaApi(rival, scheduleId, [seatIds[0]!]);

    const res = await api(late, "POST", "/payments/verify", paid);
    expect(res.statusCode).toBe(402);
    const booking = await db.booking.findUniqueOrThrow({ where: { id: BigInt(checkout.bookingId) }, include: { refunds: true } });
    expect(booking.status).toBe("FAILED");
    expect(booking.refunds[0]).toMatchObject({ status: "PENDING", amountMinor: checkout.totalMinor });
    // The rival keeps the seat.
    expect(await db.seatInventory.count({ where: { scheduleId, status: "HELD", hold: { userId: rival.id } } })).toBe(1);

    // The worker executes the refund through the gateway.
    await drainOutbox();
    expect((await db.refund.findFirstOrThrow()).status).toBe("PROCESSED");
    expect((await db.payment.findFirstOrThrow({ where: { bookingId: booking.id } })).status).toBe("REFUNDED");
  });

  it("cancels by policy: seats back, tickets void, tiered refund, then REFUNDED", async () => {
    const { scheduleId, seatIds, priceMinor } = await seedSchedule({ rows: 1, seatsPerRow: 5, startsInDays: 4 });
    const user = await createUser();
    const checkout = await checkoutViaApi(user, (await holdViaApi(user, scheduleId, [seatIds[0]!, seatIds[1]!])).holdId);
    await api(user, "POST", "/payments/verify", await payViaMockSheet(user, checkout.gatewayOrderId));

    const res = await api(user, "POST", `/bookings/${checkout.bookingId}/cancel`, undefined, { "idempotency-key": idemKey() });
    expect(res.statusCode).toBe(200);
    // Four days out is the 75% tier, floored.
    expect(res.json()).toMatchObject({ seatsReleased: 2, refundMinor: Math.floor(priceMinor * 2 * 0.75) });
    expect(await db.seatInventory.count({ where: { scheduleId, status: "AVAILABLE" } })).toBe(5);
    expect(await db.ticket.count({ where: { voidedAt: null } })).toBe(0);
    expect((await db.eventSchedule.findUniqueOrThrow({ where: { id: scheduleId } })).soldSeats).toBe(0);

    await drainOutbox();
    const booking = await db.booking.findUniqueOrThrow({ where: { id: BigInt(checkout.bookingId) }, include: { payments: true } });
    expect(booking.status).toBe("REFUNDED");
    expect(booking.payments[0]!.status).toBe("PARTIALLY_REFUNDED");

    const twice = await api(user, "POST", `/bookings/${checkout.bookingId}/cancel`, undefined, { "idempotency-key": idemKey() });
    expect(twice.statusCode).toBe(409);
  });

  it("closes self-service cancellation inside 24 hours, but support can still cancel with a full refund", async () => {
    const { scheduleId, seatIds, priceMinor } = await seedSchedule({ rows: 1, seatsPerRow: 5, startsInDays: 0.5 });
    const user = await createUser();
    const checkout = await checkoutViaApi(user, (await holdViaApi(user, scheduleId, [seatIds[0]!])).holdId);
    await api(user, "POST", "/payments/verify", await payViaMockSheet(user, checkout.gatewayOrderId));

    const self = await api(user, "POST", `/bookings/${checkout.bookingId}/cancel`, undefined, { "idempotency-key": idemKey() });
    expect(self.statusCode).toBe(409);
    expect(self.json().error.code).toBe("CANCELLATION_CLOSED");

    const admin = await createUser({ role: "ADMIN" });
    const support = await api(admin, "POST", `/admin/bookings/${checkout.bookingId}/cancel`, { reason: "Customer hospitalised" });
    expect(support.statusCode).toBe(200);
    expect(support.json().refundMinor).toBe(priceMinor);
    expect(await db.auditLog.count({ where: { action: "BOOKING_CANCEL" } })).toBe(1);
  });

  it("recovers a booking when both the browser callback and the webhook are lost", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    const user = await createUser();
    const { checkout } = await holdAndCheckout({ scheduleId, seatIds: [seatIds[0]!], userId: user.id });
    await (await mockGateway()).simulatePayment(checkout.gatewayOrderId, "success");
    // Nobody tells us. After the grace period the reconciler asks the gateway itself.
    await db.$executeRaw`UPDATE payment SET created_at = now() - interval '5 minutes'`;

    const result = await reconcilePayments();
    expect(result.confirmed).toBe(1);
    expect((await db.booking.findFirstOrThrow()).status).toBe("CONFIRMED");
  });

  it("marks abandoned checkouts FAILED once the hold has gone", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    const user = await createUser();
    await holdAndCheckout({ scheduleId, seatIds: [seatIds[0]!], userId: user.id });
    await db.$executeRaw`UPDATE seat_hold SET expires_at = now() - interval '1 second'`;
    await db.$executeRaw`UPDATE seat_inventory SET held_until = now() - interval '1 second' WHERE status = 'HELD'`;

    const swept = await sweepExpiredHolds();
    expect(swept).toMatchObject({ holds: 1, seats: 1 });
    expect((await db.booking.findFirstOrThrow()).status).toBe("FAILED");
    expect(await db.seatInventory.count({ where: { scheduleId, status: "AVAILABLE" } })).toBe(5);
  });

  it("scopes every booking read to its owner (IDOR returns 404)", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    const owner = await createUser();
    const stranger = await createUser();
    const { checkout } = await holdAndCheckout({ scheduleId, seatIds: [seatIds[0]!], userId: owner.id });

    expect((await api(stranger, "GET", `/bookings/${checkout.bookingId}`)).statusCode).toBe(404);
    expect((await api(stranger, "POST", `/bookings/${checkout.bookingId}/cancel`, undefined, { "idempotency-key": idemKey() })).statusCode).toBe(404);
    expect((await api(stranger, "GET", "/bookings")).json().items).toHaveLength(0);
    expect((await api(owner, "GET", "/bookings")).json().items).toHaveLength(1);
  });
});
