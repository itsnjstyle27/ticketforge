import { describe, expect, it } from "vitest";
import { AppError } from "../../src/errors.js";
import { db, isDeadlock } from "../../src/infra/db.js";
import { acquireHold } from "../../src/modules/inventory/hold.service.js";
import { createUsers, seedSchedule } from "../factories.js";
import { assertInvariants } from "./invariants.js";

/**
 * Promise.allSettled fires every request without awaiting between them, so they genuinely overlap in
 * the database: with a pinned pool of 20, twenty transactions run truly simultaneously and the rest
 * queue, which is realistic. A loop of awaits would serialise them and prove nothing.
 */
describe("hold acquisition under contention", () => {
  it("allows exactly one winner when 200 users claim the same seat at once", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 5, seatsPerRow: 20 });
    const users = await createUsers(200);
    const target = seatIds[0]!;

    const results = await Promise.allSettled(users.map((userId) => acquireHold({ scheduleId, seatIds: [target], userId })));

    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(199);
    // Every loser gets a clean 409: never a 500, never a raw deadlock or timeout leaking through.
    for (const r of lost) {
      expect(r.reason).toBeInstanceOf(AppError);
      expect((r.reason as AppError).statusCode).toBe(409);
    }
    expect(await db.seatInventory.count({ where: { scheduleId, seatId: target, status: "HELD" } })).toBe(1);
    await assertInvariants(scheduleId);
  });

  it("never deadlocks when overlapping multi-seat requests lock in different orders", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 10 });
    const users = await createUsers(200);

    // Adversarial: 200 requests, each wanting 3 of the same 4 seats, half listed in reverse. Locking
    // in request order deadlocks on this workload (A holds 10 and wants 12, B holds 12 and wants 10);
    // ORDER BY id makes a wait-for cycle impossible. Mutation-checked: with the locking SELECT changed
    // to lock in request order, this test saw 16 deadlocks and failed; with ORDER BY id, zero.
    const results = await Promise.allSettled(
      users.map((userId, i) => {
        const picks = [seatIds[i % 4]!, seatIds[(i + 1) % 4]!, seatIds[(i + 2) % 4]!];
        if (i % 2 === 1) picks.reverse();
        return acquireHold({ scheduleId, seatIds: picks, userId });
      }),
    );

    const deadlocks = results.filter((r) => r.status === "rejected" && isDeadlock(r.reason));
    expect(deadlocks, "lock ordering is broken somewhere").toHaveLength(0);
    // And no timeouts or 500s: every loser is a clean, fast 409.
    for (const r of results) if (r.status === "rejected") expect((r.reason as AppError).statusCode).toBe(409);
    await assertInvariants(scheduleId);
  });

  it("never oversells and never leaks inventory at 4x demand", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 5, seatsPerRow: 20 });
    const users = await createUsers(200);

    const results = await Promise.allSettled(
      users.map((userId, i) => acquireHold({ scheduleId, seatIds: [seatIds[(i * 2) % 100]!, seatIds[(i * 2 + 1) % 100]!], userId })),
    );

    const won = results.filter((r) => r.status === "fulfilled").length;
    const report = await assertInvariants(scheduleId);
    // 100 seats in 50 disjoint pairs, each pair wanted by 4 users: exactly one wins each pair.
    expect(won).toBe(50);
    expect(report.held).toBe(100);
    expect(report.available).toBe(0);
  });
});
