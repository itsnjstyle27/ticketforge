import { transaction } from "../../infra/db.js";
import { enqueue, seatsChanged } from "../../infra/outbox.js";

const BATCH = 200;

type ReleasedSeat = { seat_id: bigint; schedule_id: bigint; version: number };

/** One seats.changed event per schedule. */
function releasedEvents(released: ReleasedSeat[]) {
  const bySchedule = new Map<bigint, ReleasedSeat[]>();
  for (const seat of released) {
    const list = bySchedule.get(seat.schedule_id);
    if (list) list.push(seat);
    else bySchedule.set(seat.schedule_id, [seat]);
  }
  return [...bySchedule].map(([scheduleId, seats]) => seatsChanged(scheduleId, seats, "A"));
}

/**
 * Expire holds past their TTL and return their seats.
 *
 * A GARBAGE COLLECTOR, NOT A CORRECTNESS MECHANISM. Every read path already treats an expired hold as
 * available and hold acquisition reclaims expired seats inline; if this job is down for an hour no
 * seat is unsellable. The map just shows stale H marks and the partial index carries dead rows. That
 * is what makes it safe to run on a simple timer with no high-availability story.
 *
 * Lock order matches every other path: hold rows FIRST, then seats, both with SKIP LOCKED. A hold
 * that is being confirmed, booked or released right now is locked by that transaction and simply
 * skipped: the paying customer always wins the tie, and the sweeper never waits on anyone, so it can
 * never be half of a deadlock. (Locking seats first and holds second, as a naive sweeper does, can
 * deadlock against a confirmation that locks the hold and then the seats.)
 *
 * Batched, so a backlog after downtime never becomes one long transaction holding locks real users need.
 */
export async function sweepExpiredHolds(): Promise<{ holds: number; seats: number; orphans: number }> {
  let holds = 0;
  let seats = 0;
  for (;;) {
    const batch = await transaction(async (tx) => {
      const expired = await tx.$queryRaw<Array<{ id: bigint }>>`
        SELECT id FROM seat_hold
         WHERE status = 'ACTIVE' AND expires_at <= now()
         ORDER BY id
         LIMIT ${BATCH}
           FOR UPDATE SKIP LOCKED`;
      if (expired.length === 0) return { holds: 0, seats: 0 };
      const holdIds = expired.map((h) => h.id);

      // The booking row comes after the hold in the global order. A booking still waiting for payment
      // on an expired hold has missed its window: a capture that arrives later is refunded.
      await tx.$executeRaw`
        UPDATE booking SET status = 'FAILED', failed_at = now()
         WHERE hold_id = ANY(${holdIds}::bigint[]) AND status = 'PENDING_PAYMENT'`;

      const rows = await tx.$queryRaw<Array<{ id: bigint }>>`
        SELECT id FROM seat_inventory
         WHERE hold_id = ANY(${holdIds}::bigint[]) AND status = 'HELD'
         ORDER BY id
           FOR UPDATE SKIP LOCKED`;
      const released = await tx.$queryRaw<ReleasedSeat[]>`
        UPDATE seat_inventory
           SET status = 'AVAILABLE', hold_id = NULL, held_until = NULL, version = version + 1, updated_at = now()
         WHERE id = ANY(${rows.map((r) => r.id)}::bigint[]) AND status = 'HELD' AND held_until <= now()
        RETURNING seat_id, schedule_id, version`;
      await tx.$executeRaw`
        UPDATE seat_hold SET status = 'EXPIRED', released_at = now() WHERE id = ANY(${holdIds}::bigint[])`;

      await enqueue(tx, ...releasedEvents(released));
      return { holds: expired.length, seats: released.length };
    });
    holds += batch.holds;
    seats += batch.seats;
    if (batch.holds < BATCH) break;
  }

  // Safety net: HELD rows past expiry whose hold is no longer ACTIVE (a seat skipped above because it
  // was locked at that moment). Seats only, SKIP LOCKED: it never waits, so it cannot deadlock.
  const orphans = await transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ id: bigint }>>`
      SELECT si.id
        FROM seat_inventory si
        LEFT JOIN seat_hold h ON h.id = si.hold_id
       WHERE si.status = 'HELD' AND si.held_until <= now() - interval '1 minute'
         AND (h.id IS NULL OR h.status <> 'ACTIVE')
       ORDER BY si.id
       LIMIT 500
         FOR UPDATE OF si SKIP LOCKED`;
    if (rows.length === 0) return 0;
    const released = await tx.$queryRaw<ReleasedSeat[]>`
      UPDATE seat_inventory
         SET status = 'AVAILABLE', hold_id = NULL, held_until = NULL, version = version + 1, updated_at = now()
       WHERE id = ANY(${rows.map((r) => r.id)}::bigint[]) AND status = 'HELD'
      RETURNING seat_id, schedule_id, version`;
    await enqueue(tx, ...releasedEvents(released));
    return released.length;
  });

  return { holds, seats, orphans };
}
