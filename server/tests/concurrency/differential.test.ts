import { describe, expect, it } from "vitest";
import { db } from "../../src/infra/db.js";
import { acquireHold, releaseHold } from "../../src/modules/inventory/hold.service.js";
import { createUsers, seedSchedule } from "../factories.js";
import { assertInvariants } from "./invariants.js";

/**
 * DIFFERENTIAL TESTING: the real implementation against a deliberately naive, obviously-correct
 * model (a Map, executed serially, so it cannot have a race).
 *
 *   serial run      -> the outcome of EVERY operation and the final seat->owner map must match the
 *                      model exactly;
 *   concurrent run  -> the final state is legitimately non-deterministic, so it is checked against the
 *                      invariants and the model's rules (limits), not for equality.
 *
 * Honest limit: this checks invariants, not linearizability. A Jepsen-style checker (record a timed
 * history, search for a valid serial order) would be strictly stronger; that is the next step.
 */
type Op = { type: "hold" | "release"; user: number; seats: number[] };

const SEATS = 30;
const USERS = 40;
const MAX_HOLDS = 2; // MAX_ACTIVE_HOLDS_PER_USER in the test environment
const MAX_SEATS = 8;

function generate(count: number, seed: number): Op[] {
  let s = seed;
  const rand = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
  return Array.from({ length: count }, () => {
    const n = 1 + Math.floor(rand() * 3);
    const seats = [...new Set(Array.from({ length: n }, () => Math.floor(rand() * SEATS)))];
    return { type: rand() > 0.7 ? "release" : "hold", user: Math.floor(rand() * USERS), seats };
  });
}

/** The reference model: the rules, nothing else. */
function runModel(ops: Op[]) {
  const owner = new Map<number, number>(); // seat -> user
  const holds = new Map<number, number[][]>(); // user -> stack of holds (seat lists)
  const outcomes: boolean[] = [];
  for (const op of ops) {
    const stack = holds.get(op.user) ?? [];
    if (op.type === "hold") {
      const seated = stack.reduce((sum, h) => sum + h.length, 0);
      const ok = stack.length < MAX_HOLDS && seated + op.seats.length <= MAX_SEATS && op.seats.every((seat) => !owner.has(seat));
      if (ok) {
        for (const seat of op.seats) owner.set(seat, op.user);
        stack.push(op.seats);
        holds.set(op.user, stack);
      }
      outcomes.push(ok);
    } else {
      const last = stack.pop();
      if (last) for (const seat of last) owner.delete(seat);
      outcomes.push(Boolean(last));
    }
  }
  return { owner, outcomes };
}

async function heldOwners(scheduleId: bigint, seatIds: bigint[], userIds: bigint[]) {
  const rows = await db.seatInventory.findMany({ where: { scheduleId, status: "HELD" }, select: { seatId: true, hold: { select: { userId: true } } } });
  const seatIndex = new Map(seatIds.map((id, i) => [id.toString(), i]));
  const userIndex = new Map(userIds.map((id, i) => [id.toString(), i]));
  return new Map(rows.map((r) => [seatIndex.get(r.seatId.toString())!, userIndex.get(r.hold!.userId.toString())!]));
}

describe("differential test against a serial reference model", () => {
  it("matches the model exactly, operation by operation, when run serially", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 3, seatsPerRow: 10 });
    const userIds = await createUsers(USERS);
    const ops = generate(200, 42);
    const model = runModel(ops);

    const stacks = new Map<number, bigint[]>();
    const outcomes: boolean[] = [];
    for (const op of ops) {
      const stack = stacks.get(op.user) ?? [];
      if (op.type === "hold") {
        const hold = await acquireHold({ scheduleId, seatIds: op.seats.map((s) => seatIds[s]!), userId: userIds[op.user]! }).catch(() => null);
        if (hold) stack.push(hold.holdId);
        stacks.set(op.user, stack);
        outcomes.push(Boolean(hold));
      } else {
        const holdId = stack.pop();
        if (holdId) await releaseHold({ holdId, userId: userIds[op.user]! });
        outcomes.push(Boolean(holdId));
      }
    }

    expect(outcomes).toEqual(model.outcomes);
    expect(await heldOwners(scheduleId, seatIds, userIds)).toEqual(model.owner);
    await assertInvariants(scheduleId);
  }, 120_000);

  it("keeps every invariant and every rule when the same operations run concurrently", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 3, seatsPerRow: 10 });
    const userIds = await createUsers(USERS);
    const ops = generate(300, 1337);

    const latest = new Map<number, bigint>();
    await Promise.allSettled(
      ops.map(async (op) => {
        if (op.type === "hold") {
          const hold = await acquireHold({ scheduleId, seatIds: op.seats.map((s) => seatIds[s]!), userId: userIds[op.user]! }).catch(() => null);
          if (hold) latest.set(op.user, hold.holdId);
        } else {
          const holdId = latest.get(op.user);
          if (holdId) await releaseHold({ holdId, userId: userIds[op.user]! }).catch(() => null);
        }
      }),
    );

    await assertInvariants(scheduleId);
    // The model's rules hold even under concurrency (the quota check runs inside the transaction).
    const perUser = await db.$queryRaw<Array<{ user_id: bigint; holds: bigint; seats: bigint }>>`
      SELECT user_id, COUNT(*) AS holds, SUM(seat_count) AS seats FROM seat_hold
       WHERE schedule_id = ${scheduleId} AND status = 'ACTIVE' AND expires_at > now() GROUP BY user_id`;
    for (const u of perUser) {
      expect(Number(u.holds)).toBeLessThanOrEqual(MAX_HOLDS);
      expect(Number(u.seats)).toBeLessThanOrEqual(MAX_SEATS);
    }
  }, 120_000);
});
