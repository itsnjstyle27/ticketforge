import type { SeatUpdate } from "@ticketforge/shared";
import { kv } from "../../infra/kv.js";
import { bitmapKey, getSeatIndex } from "../catalog/seatmap.service.js";

/**
 * The fast-reject path: one bit per seat (1 = taken), checked before a request may touch PostgreSQL.
 *
 * During a rush ~99% of hold requests are doomed (200,000 people, 4,000 seats). Every doomed request
 * that reaches the database occupies a pooled connection and takes a row lock a winning request
 * needs. Rejecting the obviously-taken ones here costs ~1 ms and no connection.
 *
 * WHY A STALE BITMAP IS SAFE: it can only cause a request to fail early, never to succeed.
 *   - stale "taken" (seat actually freed): a 409 the user retries; the bitmap is re-baselined from the
 *     seat-map snapshot every few seconds;
 *   - stale "free" (seat actually taken): the request reaches the database, which refuses correctly.
 * It has no authority to grant anything, so its staleness cannot produce a double sale. Any store
 * failure fails open, because the database is the real gate.
 */
export async function fastReject(scheduleId: bigint, seatIds: bigint[]): Promise<string[] | null> {
  try {
    const index = await getSeatIndex(scheduleId);
    const positions: number[] = [];
    for (const id of seatIds) {
      const position = index.get(id.toString());
      if (position === undefined) return null; // unknown seat: let the database produce the 400
      positions.push(position);
    }
    const bits = await kv().getBits(bitmapKey(scheduleId), positions);
    if (!bits) return null; // no bitmap yet: nothing to say
    const taken = seatIds.filter((_, i) => bits[i] === 1).map(String);
    return taken.length > 0 ? taken : null;
  } catch {
    return null;
  }
}

/** Apply committed seat changes (from the event bus) to the bitmap. */
export async function applyToBitmap(scheduleId: bigint, updates: SeatUpdate[]): Promise<void> {
  try {
    const index = await getSeatIndex(scheduleId);
    const taken: number[] = [];
    const free: number[] = [];
    for (const [seatId, state] of updates) {
      const position = index.get(seatId);
      if (position === undefined) continue;
      (state === "A" ? free : taken).push(position);
    }
    await Promise.all([kv().setBits(bitmapKey(scheduleId), taken, 1), kv().setBits(bitmapKey(scheduleId), free, 0)]);
  } catch {
    // Best effort by design; the next snapshot rebuild re-baselines it.
  }
}
