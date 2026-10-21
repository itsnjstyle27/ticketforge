import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, isDeadlock } from "../../src/infra/db.js";
import { acquireHold, setConcurrencyMode } from "../../src/modules/inventory/hold.service.js";
import { createUsers, seedSchedule } from "../factories.js";
import { assertInvariants } from "./invariants.js";

/**
 * CONCURRENCY_MODE=optimistic: SERIALIZABLE + version-checked write + retry on 40001, the alternative
 * the benchmark measures. Whichever is faster, both must be correct.
 */
describe("optimistic concurrency mode is also correct", () => {
  beforeAll(() => setConcurrencyMode("optimistic"));
  afterAll(() => setConcurrencyMode("pessimistic"));

  it("still allows exactly one winner for one seat under 200 attempts", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 10 });
    const users = await createUsers(200);

    const results = await Promise.allSettled(users.map((userId) => acquireHold({ scheduleId, seatIds: [seatIds[0]!], userId })));

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results) if (r.status === "rejected") expect((r.reason as { statusCode?: number }).statusCode).toBe(409);
    expect(await db.seatInventory.count({ where: { scheduleId, status: "HELD" } })).toBe(1);
    await assertInvariants(scheduleId);
  });

  it("never oversells at 4x demand, with no deadlocks", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 5, seatsPerRow: 20 });
    const users = await createUsers(200);

    const results = await Promise.allSettled(
      users.map((userId, i) => acquireHold({ scheduleId, seatIds: [seatIds[(i * 2) % 100]!, seatIds[(i * 2 + 1) % 100]!], userId })),
    );

    expect(results.filter((r) => r.status === "rejected" && isDeadlock(r.reason))).toHaveLength(0);
    const report = await assertInvariants(scheduleId);
    expect(report.held).toBe(results.filter((r) => r.status === "fulfilled").length * 2);
  });
});
