import { afterAll, describe, expect, it } from "vitest";
import { type BusEvent, eventBus } from "../../src/infra/bus.js";
import { db, transaction } from "../../src/infra/db.js";
import { acquireHold } from "../../src/modules/inventory/hold.service.js";
import { auditSoldCounters, cleanupIdempotencyKeys } from "../../src/worker/jobs/maintenance.js";
import { MAX_ATTEMPTS, dispatchOutbox } from "../../src/worker/jobs/outbox-dispatcher.js";
import { sweepExpiredHolds } from "../../src/worker/jobs/hold-sweeper.js";
import { createUser, holdAndCheckout, seedSchedule } from "../factories.js";

describe("the worker", () => {
  afterAll(async () => {
    await eventBus().close();
  });

  it("publishes committed seat changes to the bus and marks them delivered", async () => {
    const received: BusEvent[] = [];
    await eventBus().subscribe((e) => received.push(e), () => undefined);
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    await db.outboxEvent.updateMany({ data: { processedAt: new Date() } }); // ignore setup events
    const user = await createUser();
    await acquireHold({ scheduleId, seatIds: [seatIds[1]!], userId: user.id });

    const result = await dispatchOutbox();
    expect(result.processed).toBe(1);
    await expect.poll(() => received.length, { timeout: 3000 }).toBeGreaterThan(0);
    expect(received[0]).toEqual({ kind: "seats", scheduleId: scheduleId.toString(), updates: [[seatIds[1]!.toString(), "H", 1]] });
    expect(await db.outboxEvent.count({ where: { processedAt: null } })).toBe(0);
  });

  it("backs off on failure and dead-letters after the attempt limit", async () => {
    // A refund whose gateway payment does not exist: the handler fails every time.
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    const user = await createUser();
    const { checkout } = await holdAndCheckout({ scheduleId, seatIds: [seatIds[0]!], userId: user.id });
    const payment = await db.payment.findFirstOrThrow();
    const refund = await db.refund.create({
      data: { paymentId: payment.id, bookingId: BigInt(checkout.bookingId), gatewayPaymentId: "pay_missing", idempotencyKey: "test-missing", amountMinor: 100, reason: "test" },
    });
    await db.outboxEvent.updateMany({ data: { processedAt: new Date() } });
    const event = await db.outboxEvent.create({ data: { aggregate: "refund", aggregateId: refund.id.toString(), eventType: "refund.requested", payload: { refundId: refund.id.toString() } } });

    expect((await dispatchOutbox()).failed).toBe(1);
    const afterFirst = await db.outboxEvent.findUniqueOrThrow({ where: { id: event.id } });
    expect(afterFirst.attempts).toBe(1);
    expect(afterFirst.availableAt.getTime()).toBeGreaterThan(Date.now());
    expect(afterFirst.lastError).toMatch(/not found/i);

    await db.outboxEvent.update({ where: { id: event.id }, data: { attempts: MAX_ATTEMPTS - 1, availableAt: new Date() } });
    expect((await dispatchOutbox()).deadLettered).toBe(1);
    expect((await db.outboxEvent.findUniqueOrThrow({ where: { id: event.id } })).deadLetteredAt).not.toBeNull();
  });

  it("expires holds and returns their seats", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    const user = await createUser();
    const hold = await acquireHold({ scheduleId, seatIds: [seatIds[0]!, seatIds[1]!], userId: user.id });
    await db.$executeRaw`UPDATE seat_hold SET expires_at = now() - interval '1 second' WHERE id = ${hold.holdId}`;
    await db.$executeRaw`UPDATE seat_inventory SET held_until = now() - interval '1 second' WHERE hold_id = ${hold.holdId}`;

    expect(await sweepExpiredHolds()).toMatchObject({ holds: 1, seats: 2 });
    expect((await db.seatHold.findUniqueOrThrow({ where: { id: hold.holdId } })).status).toBe("EXPIRED");
    expect(await db.seatInventory.count({ where: { scheduleId, status: "AVAILABLE" } })).toBe(5);
  });

  it("skips a hold that a confirmation has locked instead of waiting (the payer wins ties)", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    const user = await createUser();
    const hold = await acquireHold({ scheduleId, seatIds: [seatIds[0]!], userId: user.id });
    await db.$executeRaw`UPDATE seat_hold SET expires_at = now() - interval '1 second' WHERE id = ${hold.holdId}`;
    await db.$executeRaw`UPDATE seat_inventory SET held_until = now() - interval '1 second' WHERE hold_id = ${hold.holdId}`;

    let release!: () => void;
    const locked = new Promise<void>((resolve) => (release = resolve));
    let acquired!: () => void;
    const lockTaken = new Promise<void>((resolve) => (acquired = resolve));
    // Simulates confirmBooking holding the hold row lock mid-transaction.
    const confirmation = transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM seat_hold WHERE id = ${hold.holdId} FOR UPDATE`;
      acquired();
      await locked;
    });
    await lockTaken;

    const started = Date.now();
    const swept = await sweepExpiredHolds();
    expect(Date.now() - started).toBeLessThan(1000); // never blocked
    expect(swept.holds).toBe(0);
    release();
    await confirmation;
    expect((await db.seatHold.findUniqueOrThrow({ where: { id: hold.holdId } })).status).toBe("ACTIVE");
  });

  it("makes sold_seats drift loud", async () => {
    const { scheduleId } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    expect((await auditSoldCounters()).drifted).toBe(0);
    await db.eventSchedule.update({ where: { id: scheduleId }, data: { soldSeats: 2 } });
    expect((await auditSoldCounters()).drifted).toBe(1);
  });

  it("deletes expired idempotency keys", async () => {
    const user = await createUser();
    await db.idempotencyKey.createMany({
      data: [
        { userId: user.id, key: "old-key-0000000000", endpoint: "POST /x", requestHash: "0".repeat(64), lockedUntil: new Date(), expiresAt: new Date(Date.now() - 1000) },
        { userId: user.id, key: "new-key-0000000000", endpoint: "POST /x", requestHash: "0".repeat(64), lockedUntil: new Date(), expiresAt: new Date(Date.now() + 60_000) },
      ],
    });
    expect((await cleanupIdempotencyKeys()).deleted).toBe(1);
    expect(await db.idempotencyKey.count()).toBe(1);
  });
});
