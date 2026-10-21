import { describe, expect, it } from "vitest";
import type { AppError } from "../../src/errors.js";
import { db, isDeadlock } from "../../src/infra/db.js";
import { acquireBestAvailable, acquireHold, releaseHold } from "../../src/modules/inventory/hold.service.js";
import { sweepExpiredHolds } from "../../src/worker/jobs/hold-sweeper.js";
import { createUsers, seedSchedule } from "../factories.js";
import { assertInvariants } from "./invariants.js";

const expireHolds = (holdIds: bigint[]) =>
  db.$transaction([
    db.$executeRaw`UPDATE seat_hold SET expires_at = now() - interval '1 minute' WHERE id = ANY(${holdIds}::bigint[])`,
    db.$executeRaw`UPDATE seat_inventory SET held_until = now() - interval '1 minute' WHERE hold_id = ANY(${holdIds}::bigint[])`,
  ]);

describe("adversarial concurrency", () => {
  it("survives a mixed storm of holds, expiries, inline reclaims, releases and sweeps", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 10, seatsPerRow: 20 });
    const users = await createUsers(300);
    const pair = (i: number) => [seatIds[(i * 3) % 200]!, seatIds[(i * 3 + 1) % 200]!];

    // Wave 1: acquisitions competing with each other and with interleaved sweeps.
    const won: Array<{ holdId: bigint; userId: bigint }> = [];
    const wave1: Array<Promise<unknown>> = users.slice(0, 150).map((userId, i) =>
      acquireHold({ scheduleId, seatIds: pair(i), userId })
        .then((h) => won.push({ holdId: h.holdId, userId }))
        .catch(() => null),
    );
    for (let i = 0; i < 8; i++) wave1.push(new Promise((r) => setTimeout(r, i * 15)).then(() => sweepExpiredHolds()));
    await Promise.allSettled(wave1);

    // Expire half of the winners behind everyone's back, then storm again: new buyers reclaim the
    // expired seats inline while the sweeper and the original owners' releases race them.
    const expired = won.slice(0, Math.floor(won.length / 2));
    await expireHolds(expired.map((w) => w.holdId));
    const wave2: Array<Promise<unknown>> = [
      ...users.slice(150).map((userId, i) => acquireHold({ scheduleId, seatIds: pair(i), userId }).catch(() => null)),
      ...expired.map((w) => releaseHold({ holdId: w.holdId, userId: w.userId }).catch(() => null)),
      ...won.slice(expired.length).map((w, i) => (i % 2 ? releaseHold({ holdId: w.holdId, userId: w.userId }).catch(() => null) : Promise.resolve())),
      ...Array.from({ length: 6 }, (_, i) => new Promise((r) => setTimeout(r, i * 10)).then(() => sweepExpiredHolds())),
    ];
    const results = await Promise.allSettled(wave2);
    expect(results.filter((r) => r.status === "rejected" && isDeadlock(r.reason))).toHaveLength(0);

    await sweepExpiredHolds();
    const report = await assertInvariants(scheduleId, { afterSweep: true });
    expect(report.total).toBe(200);
  });

  it("produces zero deadlocks across 500 overlapping multi-seat requests in random order", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 5, seatsPerRow: 10 });
    const users = await createUsers(500);

    // Every request wants a random subset of the same 20 seats, in random order.
    let seed = 7;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const results = await Promise.allSettled(
      users.map((userId) => {
        const picks = new Set<bigint>();
        while (picks.size < 4) picks.add(seatIds[Math.floor(rand() * 20)]!);
        return acquireHold({ scheduleId, seatIds: [...picks], userId });
      }),
    );

    expect(results.filter((r) => r.status === "rejected" && isDeadlock(r.reason)), "lock ordering is broken somewhere").toHaveLength(0);
    for (const r of results) if (r.status === "rejected") expect((r.reason as AppError).statusCode).toBe(409);
    await assertInvariants(scheduleId);
  });

  it("never holds more seats than exist when demand is 10x supply", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 20 });
    const users = await createUsers(200);

    const results = await Promise.allSettled(users.map((userId, i) => acquireHold({ scheduleId, seatIds: [seatIds[i % 20]!], userId })));

    const succeeded = results.filter((r) => r.status === "fulfilled").length;
    const report = await assertInvariants(scheduleId);
    expect(succeeded).toBe(20); // each seat has ten contenders and exactly one winner
    expect(report.held).toBe(20);
    expect(report.available).toBe(0);
  });

  it("reclaims expired holds inline: correctness never depends on the sweeper", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 10 });
    const [first, second] = await createUsers(2);
    const hold = await acquireHold({ scheduleId, seatIds: [seatIds[0]!], userId: first! });

    // Expire it WITHOUT running the sweeper. Another buyer can claim the seat immediately; the
    // sweeper is a garbage collector, not a correctness mechanism.
    await expireHolds([hold.holdId]);
    const next = await acquireHold({ scheduleId, seatIds: [seatIds[0]!], userId: second! });

    expect(next.holdId).not.toEqual(hold.holdId);
    await assertInvariants(scheduleId);
    // The first buyer cannot take it back: the seat now belongs to a live hold.
    await expect(acquireHold({ scheduleId, seatIds: [seatIds[0]!], userId: first! })).rejects.toMatchObject({ statusCode: 409 });
  });

  it("spreads concurrent best-available requests without overlap (SKIP LOCKED)", async () => {
    const { scheduleId } = await seedSchedule({ rows: 6, seatsPerRow: 20 });
    const users = await createUsers(80);

    const results = await Promise.allSettled(users.map((userId) => acquireBestAvailable({ scheduleId, quantity: 2, userId })));
    const won = results.filter((r) => r.status === "fulfilled").length;
    expect(results.filter((r) => r.status === "rejected" && isDeadlock(r.reason))).toHaveLength(0);
    // 120 seats, 80 requests for pairs: SKIP LOCKED lets them spread across rows instead of queueing
    // on the front row, so the large majority succeed in one pass.
    expect(won).toBeGreaterThan(40);

    // Every hold is a pair of adjacent seats in one row.
    const holds = await db.seatHold.findMany({ where: { scheduleId, status: "ACTIVE" }, include: { inventory: { include: { seat: true } } } });
    for (const h of holds) {
      const seats = h.inventory.map((i) => i.seat).sort((a, b) => a.seatNumber - b.seatNumber);
      expect(seats).toHaveLength(2);
      expect(seats[0]!.rowLabel).toBe(seats[1]!.rowLabel);
      expect(seats[1]!.seatNumber - seats[0]!.seatNumber).toBe(1);
    }
    await assertInvariants(scheduleId);
  });
});
