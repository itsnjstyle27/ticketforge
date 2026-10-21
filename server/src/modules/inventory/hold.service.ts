import { performance } from "node:perf_hooks";
import type { HoldView } from "@ticketforge/shared";
import { config } from "../../config.js";
import { BadRequestError, ConflictError, GoneError, NotFoundError } from "../../errors.js";
import { Prisma, type Tx, db, isLockTimeout, isSerializationFailure, transaction } from "../../infra/db.js";
import { logger } from "../../infra/logger.js";
import { holdDuration, serializationRetries } from "../../infra/metrics.js";
import { enqueue, seatsChanged } from "../../infra/outbox.js";
import { audit } from "../admin/audit.js";

/**
 * THE CONCURRENCY CORE.
 *
 * A seat is inventory with quantity one, and at sales-open thousands of requests target the same row
 * within milliseconds. Exactly one may win; the rest must fail fast, cleanly (409, never 500), and
 * the seat must not leak if the winner abandons checkout.
 *
 * GLOBAL LOCK ORDER (every path in the codebase follows it, so no wait-for cycle can exist):
 *   1. per-user advisory lock (hold acquisition only)
 *   2. seat_hold row
 *   3. payment row
 *   4. booking row
 *   5. seat_inventory rows, ALWAYS ORDER BY id
 * A path that needs an earlier lock after a later one uses SKIP LOCKED instead of waiting.
 */

export interface HoldResult {
  holdId: bigint;
  scheduleId: bigint;
  expiresAt: Date;
  totalMinor: number;
  seats: Array<{ seatId: bigint; label: string; priceMinor: number }>;
}

type LockedRow = { id: bigint; seat_id: bigint; price_minor: number; label: string; claimable: boolean; version: number };

/** Under pathological contention, fail fast (409 BUSY) rather than occupy a pooled connection. */
const LOCK_TIMEOUT = "5s";
const OPTIMISTIC_MAX_ATTEMPTS = 6;

let concurrencyMode: "pessimistic" | "optimistic" = config.inventory.concurrencyMode;

/** Switch strategies at runtime: the benchmark measures both in one process, and so do the tests. */
export function setConcurrencyMode(mode: "pessimistic" | "optimistic") {
  concurrencyMode = mode;
}

/** SET LOCAL, parameterised: set_config(..., is_local => true) lasts until the transaction ends. */
async function setLockTimeout(tx: Tx) {
  await tx.$queryRaw`SELECT set_config('lock_timeout', ${LOCK_TIMEOUT}, true)`;
}

export async function assertBookable(scheduleId: bigint): Promise<void> {
  const s = await db.eventSchedule.findUnique({ where: { id: scheduleId }, select: { status: true, salesOpenAt: true, startsAt: true } });
  if (!s || s.status === "DRAFT") throw new NotFoundError("Event");
  const now = new Date();
  if (s.status !== "ON_SALE" || s.startsAt <= now) throw new ConflictError("Sales are closed for this show", undefined, "SALES_CLOSED");
  if (s.salesOpenAt > now) {
    throw new ConflictError("Sales have not opened yet", { salesOpenAt: s.salesOpenAt.toISOString() }, "SALES_NOT_OPEN");
  }
}

function validateSeatIds(seatIds: bigint[]) {
  if (seatIds.length === 0) throw new BadRequestError("Select at least one seat");
  if (seatIds.length > config.inventory.maxSeatsPerHold) {
    throw new BadRequestError(`You can hold at most ${config.inventory.maxSeatsPerHold} seats at a time`);
  }
  // A client sending [5, 5, 5] must not lock row 5 three times or be charged three times.
  if (new Set(seatIds.map(String)).size !== seatIds.length) throw new BadRequestError("Duplicate seat ids in request");
}

/**
 * Per-user limits, checked INSIDE the transaction. Counting outside it would be the same
 * check-then-act race the whole module exists to prevent: ten parallel requests would all count
 * zero. A transaction-scoped advisory lock serialises one user's own attempts (different users never
 * contend on it), and is safe behind PgBouncer in transaction mode because it dies with the transaction.
 * In optimistic mode SERIALIZABLE detects the write skew instead, so the advisory lock is skipped.
 */
async function enforceQuota(tx: Tx, userId: bigint, scheduleId: bigint, requested: number, serialise: boolean) {
  if (serialise) {
    await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtextextended(${`hold-quota:${userId}`}, 0))) AS l`;
  }
  const [quota] = await tx.$queryRaw<Array<{ holds: bigint; seats_here: bigint }>>`
    SELECT COUNT(*) AS holds,
           COALESCE(SUM(seat_count) FILTER (WHERE schedule_id = ${scheduleId}), 0)::bigint AS seats_here
      FROM seat_hold
     WHERE user_id = ${userId} AND status = 'ACTIVE' AND expires_at > now()`;
  if (Number(quota?.holds ?? 0) >= config.inventory.maxActiveHoldsPerUser) {
    throw new ConflictError("You already have an active reservation. Complete or release it first.", undefined, "HOLD_LIMIT");
  }
  if (Number(quota?.seats_here ?? 0) + requested > config.inventory.maxSeatsPerHold) {
    throw new ConflictError(`You can hold at most ${config.inventory.maxSeatsPerHold} seats for one show`, undefined, "SEAT_LIMIT");
  }
}

/** Shared by every acquisition strategy once the candidate rows are known (and, if pessimistic, locked). */
async function createHold(
  tx: Tx,
  input: { scheduleId: bigint; userId: bigint; rows: LockedRow[]; requested: number; optimistic: boolean },
): Promise<HoldResult> {
  const { scheduleId, userId, rows, requested } = input;
  if (rows.length !== requested) throw new BadRequestError("One or more seats do not exist in this show");

  // Decide only now, while holding the locks: nothing can change between this check and the write.
  // An expired hold counts as claimable and is reclaimed inline, so correctness never depends on the
  // sweeper having run. (The expired hold's row keeps status ACTIVE until the sweeper tidies it; every
  // reader treats ACTIVE + expires_at <= now() as expired.)
  const unavailable = rows.filter((r) => !r.claimable);
  if (unavailable.length > 0) {
    throw new ConflictError("Some of those seats were just taken", { unavailableSeatIds: unavailable.map((r) => r.seat_id.toString()) }, "SEATS_UNAVAILABLE");
  }

  const totalMinor = rows.reduce((sum, r) => sum + r.price_minor, 0);
  const [hold] = await tx.$queryRaw<Array<{ id: bigint; expires_at: Date }>>`
    INSERT INTO seat_hold (schedule_id, user_id, status, seat_count, total_minor, expires_at)
    VALUES (${scheduleId}, ${userId}, 'ACTIVE', ${rows.length}, ${totalMinor}, now() + make_interval(secs => ${config.inventory.holdTtlSeconds}))
    RETURNING id, expires_at`;
  if (!hold) throw new Error("hold insert returned no row");

  const ids = rows.map((r) => r.id);
  // The WHERE clause repeats the availability predicate (pessimistic) or pins the version read
  // (optimistic). With locks held it always matches every row; if it ever does not, a belief about
  // the locking is false and we want a loud log line, not silent corruption.
  const updated = input.optimistic
    ? await tx.$queryRaw<Array<{ seat_id: bigint; version: number }>>`
        UPDATE seat_inventory si
           SET status = 'HELD', hold_id = ${hold.id}, held_until = ${hold.expires_at}, version = si.version + 1, updated_at = now()
          FROM unnest(${ids}::bigint[], ${rows.map((r) => r.version)}::int[]) AS v(id, ver)
         WHERE si.id = v.id AND si.version = v.ver
        RETURNING si.seat_id, si.version`
    : await tx.$queryRaw<Array<{ seat_id: bigint; version: number }>>`
        UPDATE seat_inventory
           SET status = 'HELD', hold_id = ${hold.id}, held_until = ${hold.expires_at}, version = version + 1, updated_at = now()
         WHERE id = ANY(${ids}::bigint[])
           AND (status = 'AVAILABLE' OR (status = 'HELD' AND held_until <= now()))
        RETURNING seat_id, version`;
  if (updated.length !== rows.length) {
    if (!input.optimistic) logger.error({ expected: rows.length, updated: updated.length, scheduleId: scheduleId.toString() }, "INVARIANT VIOLATION: locked rows changed under us");
    throw new ConflictError("Some of those seats were just taken", undefined, "SEATS_UNAVAILABLE");
  }

  // The broadcast is part of this transaction's atomic unit (transactional outbox).
  await enqueue(tx, seatsChanged(scheduleId, updated, "H"));

  return {
    holdId: hold.id,
    scheduleId,
    expiresAt: hold.expires_at,
    totalMinor,
    seats: rows.map((r) => ({ seatId: r.seat_id, label: r.label, priceMinor: r.price_minor })),
  };
}

async function acquirePessimistic(scheduleId: bigint, seatIds: bigint[], userId: bigint): Promise<HoldResult> {
  return transaction(async (tx) => {
    await setLockTimeout(tx);
    await enforceQuota(tx, userId, scheduleId, seatIds.length, true);
    // SELECT ... FOR UPDATE takes an exclusive row lock and, on unblocking under READ COMMITTED,
    // re-reads the committed row (EvalPlanQual), so a queued contender sees HELD and fails cleanly.
    //
    // ORDER BY si.id IS THE DEADLOCK PREVENTION. A transaction waiting for row X already holds only
    // rows with smaller ids, so no cycle in the wait-for graph can be constructed (resource ordering,
    // the dining-philosophers fix). DO NOT change or remove it. `FOR UPDATE OF si` locks inventory
    // rows only, not the joined seat catalogue rows other buyers in the section also read.
    const rows = await tx.$queryRaw<LockedRow[]>`
      SELECT si.id, si.seat_id, si.price_minor, s.label, si.version,
             (si.status = 'AVAILABLE' OR (si.status = 'HELD' AND si.held_until <= now())) AS claimable
        FROM seat_inventory si
        JOIN seat s ON s.id = si.seat_id
       WHERE si.schedule_id = ${scheduleId}
         AND si.seat_id = ANY(${seatIds}::bigint[])
       ORDER BY si.id
         FOR UPDATE OF si`;
    return createHold(tx, { scheduleId, userId, rows, requested: seatIds.length, optimistic: false });
  });
}

/**
 * The alternative, for the benchmark (CONCURRENCY_MODE=optimistic): SERIALIZABLE (SSI), a plain read,
 * a version-guarded write, and retries on 40001. Under a sales rush nearly every transaction conflicts,
 * so most abort and retry, and retries re-contend; pessimistic locking makes contenders queue instead.
 * Optimistic wins when conflicts are rare. Which wins here is measured, not asserted (docs/benchmarks.md).
 */
async function acquireOptimistic(scheduleId: bigint, seatIds: bigint[], userId: bigint): Promise<HoldResult> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await transaction(
        async (tx) => {
          await enforceQuota(tx, userId, scheduleId, seatIds.length, false);
          const rows = await tx.$queryRaw<LockedRow[]>`
            SELECT si.id, si.seat_id, si.price_minor, s.label, si.version,
                   (si.status = 'AVAILABLE' OR (si.status = 'HELD' AND si.held_until <= now())) AS claimable
              FROM seat_inventory si
              JOIN seat s ON s.id = si.seat_id
             WHERE si.schedule_id = ${scheduleId}
               AND si.seat_id = ANY(${seatIds}::bigint[])
             ORDER BY si.id`;
          return createHold(tx, { scheduleId, userId, rows, requested: seatIds.length, optimistic: true });
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
    } catch (err) {
      if (!isSerializationFailure(err)) throw err;
      if (attempt >= OPTIMISTIC_MAX_ATTEMPTS) throw new ConflictError("These seats are in high demand. Please try again.", undefined, "CONFLICT_RETRY");
      serializationRetries.inc();
      // Jittered backoff so retries do not re-collide in lockstep.
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 10 * attempt));
    }
  }
}

export async function acquireHold(input: { scheduleId: bigint; seatIds: bigint[]; userId: bigint }): Promise<HoldResult> {
  validateSeatIds(input.seatIds);
  await assertBookable(input.scheduleId);
  const mode = concurrencyMode;
  const started = performance.now();
  try {
    return mode === "optimistic"
      ? await acquireOptimistic(input.scheduleId, input.seatIds, input.userId)
      : await acquirePessimistic(input.scheduleId, input.seatIds, input.userId);
  } catch (err) {
    if (isLockTimeout(err)) throw new ConflictError("These seats are in high demand right now. Please try again.", undefined, "BUSY");
    throw err;
  } finally {
    holdDuration.observe({ mode }, (performance.now() - started) / 1000);
  }
}

class CandidateTaken extends Error {}

/**
 * Best available: find N adjacent claimable seats and hold them.
 *
 * Runs are found with the gaps-and-islands technique (seat_number - ROW_NUMBER() is constant along an
 * unbroken run). PostgreSQL forbids FOR UPDATE alongside window functions, so each candidate run is
 * then locked with FOR UPDATE SKIP LOCKED in its own short transaction. SKIP LOCKED is the point:
 * without it, 200 concurrent requests all queue on the same front-row seats (a lock convoy, throughput
 * collapses to serial); with it, a request that finds a window partly claimed moves on immediately.
 * Candidates after the best one are shuffled so simultaneous requests spread across the venue.
 */
export async function acquireBestAvailable(input: { scheduleId: bigint; quantity: number; ticketTypeId?: bigint; userId: bigint }): Promise<HoldResult> {
  const { scheduleId, quantity, ticketTypeId, userId } = input;
  if (quantity < 1 || quantity > config.inventory.maxSeatsPerHold) {
    throw new BadRequestError(`Choose between 1 and ${config.inventory.maxSeatsPerHold} seats`);
  }
  await assertBookable(scheduleId);

  const candidates = await db.$queryRaw<Array<{ seat_ids: bigint[] }>>`
    WITH claimable AS (
      SELECT si.seat_id, s.section_id, s.row_label, s.seat_number, s.pos_y, sec.display_order,
             s.seat_number - ROW_NUMBER() OVER (PARTITION BY s.section_id, s.row_label ORDER BY s.seat_number) AS grp
        FROM seat_inventory si
        JOIN seat s     ON s.id = si.seat_id
        JOIN section sec ON sec.id = s.section_id
       WHERE si.schedule_id = ${scheduleId}
         AND (si.status = 'AVAILABLE' OR (si.status = 'HELD' AND si.held_until <= now()))
         ${ticketTypeId ? Prisma.sql`AND si.ticket_type_id = ${ticketTypeId}` : Prisma.empty}
    ),
    runs AS (
      SELECT section_id, row_label, grp, MIN(display_order) AS display_order, MIN(pos_y) AS pos_y,
             MIN(seat_number) AS first_seat, COUNT(*) AS len
        FROM claimable
       GROUP BY section_id, row_label, grp
      HAVING COUNT(*) >= ${quantity}
    ),
    -- Tile each run into non-overlapping windows, centred: a 20-seat run yields ten pairs, so
    -- simultaneous requests have distinct candidates to spread across instead of one per row.
    windows AS (
      SELECT r.section_id, r.row_label, r.grp, r.display_order, r.pos_y,
             r.first_seat + (r.len % ${quantity}) / 2 + w.k * ${quantity} AS start_seat,
             abs((w.k * ${quantity} + ${quantity} / 2.0) - (r.len - r.len % ${quantity}) / 2.0) AS off_centre
        FROM runs r
        CROSS JOIN LATERAL generate_series(0, r.len / ${quantity} - 1) AS w(k)
    ),
    ranked AS (
      SELECT * FROM windows ORDER BY display_order, pos_y, off_centre LIMIT 64
    )
    SELECT (SELECT array_agg(c.seat_id ORDER BY c.seat_number)
              FROM claimable c
             WHERE c.section_id = k.section_id AND c.row_label = k.row_label AND c.grp = k.grp
               AND c.seat_number >= k.start_seat AND c.seat_number < k.start_seat + ${quantity}) AS seat_ids
      FROM ranked k
     ORDER BY k.display_order, k.pos_y, k.off_centre`;

  const [first, ...rest] = candidates;
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rest[i], rest[j]] = [rest[j]!, rest[i]!];
  }
  const attempts = (first ? [first, ...rest] : []).slice(0, 10);

  for (const candidate of attempts) {
    try {
      return await transaction(async (tx) => {
        await setLockTimeout(tx);
        await enforceQuota(tx, userId, scheduleId, quantity, true);
        const rows = await tx.$queryRaw<LockedRow[]>`
          SELECT si.id, si.seat_id, si.price_minor, s.label, si.version,
                 (si.status = 'AVAILABLE' OR (si.status = 'HELD' AND si.held_until <= now())) AS claimable
            FROM seat_inventory si
            JOIN seat s ON s.id = si.seat_id
           WHERE si.schedule_id = ${scheduleId} AND si.seat_id = ANY(${candidate.seat_ids}::bigint[])
           ORDER BY si.id
             FOR UPDATE OF si SKIP LOCKED`;
        if (rows.length < quantity || rows.some((r) => !r.claimable)) throw new CandidateTaken();
        return createHold(tx, { scheduleId, userId, rows, requested: quantity, optimistic: false });
      });
    } catch (err) {
      if (err instanceof CandidateTaken) continue; // rolled back, locks released: try the next run
      if (isLockTimeout(err)) continue;
      throw err;
    }
  }
  throw new ConflictError(`No ${quantity} seats together are available right now`, undefined, "NO_CONTIGUOUS_SEATS");
}

/**
 * Release a hold (the owner, or an admin force-release).
 *
 * It takes locks too: the sweeper may be expiring this hold at the same moment. Lock order: hold row,
 * booking row, then seats ORDER BY id. A pending booking on the hold becomes FAILED in the same
 * transaction, so a payment that captures later is refunded rather than resurrecting the booking.
 */
export async function releaseHold(input: { holdId: bigint; userId: bigint; admin?: { ip?: string } }): Promise<{ released: number }> {
  const { holdId, userId, admin } = input;
  return transaction(async (tx) => {
    const [hold] = await tx.$queryRaw<Array<{ id: bigint; user_id: bigint; schedule_id: bigint; status: string }>>`
      SELECT id, user_id, schedule_id, status::text AS status FROM seat_hold WHERE id = ${holdId} FOR UPDATE`;
    // Ownership is part of the lookup: "not yours" is indistinguishable from "does not exist" (404).
    if (!hold || (!admin && hold.user_id !== userId)) throw new NotFoundError("Reservation");
    if (hold.status !== "ACTIVE") return { released: 0 }; // already released, expired or converted: a no-op

    if (admin) {
      // Force-releasing under an in-flight payment would manufacture an orphaned payment. Refuse
      // rather than trust support staff, under pressure from an angry customer, to check.
      const inFlight = await tx.payment.count({ where: { booking: { holdId }, status: "CREATED" } });
      if (inFlight > 0) throw new ConflictError("A payment is in progress for this reservation. Wait for it to settle or cancel the booking instead.", undefined, "PAYMENT_IN_FLIGHT");
    }

    await tx.$executeRaw`
      UPDATE booking SET status = 'FAILED', failed_at = now() WHERE hold_id = ${holdId} AND status = 'PENDING_PAYMENT'`;

    const rows = await tx.$queryRaw<Array<{ id: bigint }>>`
      SELECT id FROM seat_inventory WHERE hold_id = ${holdId} AND status = 'HELD' ORDER BY id FOR UPDATE`;
    // Redundant predicates on purpose: they guard against a future refactor that drops the lock.
    const updated = await tx.$queryRaw<Array<{ seat_id: bigint; version: number }>>`
      UPDATE seat_inventory
         SET status = 'AVAILABLE', hold_id = NULL, held_until = NULL, version = version + 1, updated_at = now()
       WHERE id = ANY(${rows.map((r) => r.id)}::bigint[]) AND status = 'HELD' AND hold_id = ${holdId}
      RETURNING seat_id, version`;
    await tx.seatHold.update({ where: { id: holdId }, data: { status: "RELEASED", releasedAt: new Date() } });
    if (updated.length > 0) await enqueue(tx, seatsChanged(hold.schedule_id, updated, "A"));
    if (admin) {
      await audit(tx, {
        actorId: userId,
        action: "HOLD_FORCE_RELEASE",
        entityType: "seat_hold",
        entityId: holdId.toString(),
        before: { status: "ACTIVE", ownerId: hold.user_id },
        after: { status: "RELEASED", seats: updated.length },
        ipAddress: admin.ip,
      });
    }
    return { released: updated.length };
  });
}

function toHoldView(hold: { id: bigint; scheduleId: bigint; expiresAt: Date; totalMinor: number }, seats: Array<{ seatId: bigint; label: string; priceMinor: number }>): HoldView {
  return {
    holdId: hold.id.toString(),
    scheduleId: hold.scheduleId.toString(),
    expiresAt: hold.expiresAt.toISOString(),
    serverTime: new Date().toISOString(),
    totalMinor: hold.totalMinor,
    seats: seats.map((s) => ({ seatId: s.seatId.toString(), label: s.label, priceMinor: s.priceMinor })),
  };
}

export function holdResultToView(result: HoldResult): HoldView {
  return toHoldView({ id: result.holdId, scheduleId: result.scheduleId, expiresAt: result.expiresAt, totalMinor: result.totalMinor }, result.seats);
}

const holdInclude = { inventory: { where: { status: "HELD" as const }, orderBy: { id: "asc" as const }, select: { seatId: true, priceMinor: true, seat: { select: { label: true } } } } };

export async function getHold(holdId: bigint, userId: bigint): Promise<HoldView> {
  const hold = await db.seatHold.findFirst({ where: { id: holdId, userId }, include: holdInclude });
  if (!hold) throw new NotFoundError("Reservation");
  if (hold.status !== "ACTIVE" || hold.expiresAt <= new Date()) throw new GoneError("This reservation has expired");
  return toHoldView(hold, hold.inventory.map((i) => ({ seatId: i.seatId, label: i.seat.label, priceMinor: i.priceMinor })));
}

export async function findActiveHold(userId: bigint, scheduleId: bigint): Promise<HoldView | null> {
  const hold = await db.seatHold.findFirst({
    where: { userId, scheduleId, status: "ACTIVE", expiresAt: { gt: new Date() } },
    orderBy: { id: "desc" },
    include: holdInclude,
  });
  return hold ? toHoldView(hold, hold.inventory.map((i) => ({ seatId: i.seatId, label: i.seat.label, priceMinor: i.priceMinor }))) : null;
}
