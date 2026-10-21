import type { SeatMapLayout } from "@ticketforge/shared";
import { NotFoundError } from "../../errors.js";
import { db } from "../../infra/db.js";
import { kv } from "../../infra/kv.js";
import { logger } from "../../infra/logger.js";

/**
 * The seat map is the hardest read in the system: during a rush everyone is on it, refreshing, and
 * it is the largest payload. Three problems, three answers:
 *
 * 1. Payload: split the static layout (positions, labels, sections; never changes for a schedule)
 *    from the volatile status, packed one character per seat (4 KB for 4,000 seats, not 250 KB).
 * 2. Invalidation: a hold invalidates only the 4 KB status, never the 400 KB layout.
 * 3. Stampede: when the 3 s status entry expires mid-rush, exactly one request rebuilds it (a short
 *    SET NX lock) while the rest are served a longer-lived stale copy.
 *
 * The cache is a fallback. Freshness comes from WebSocket deltas within ~100 ms.
 */
const LAYOUT_TTL = 3600;
const STATUS_TTL = 3;
const STALE_TTL = 60;
const BITMAP_TTL = 60;

const keys = {
  layout: (id: bigint) => `seatmap:${id}:layout`,
  status: (id: bigint) => `seatmap:${id}:status`,
  stale: (id: bigint) => `seatmap:${id}:status:stale`,
  lock: (id: bigint) => `seatmap:${id}:status:lock`,
  bitmap: (id: bigint) => `bitmap:taken:${id}`,
};

// L1: the layout is immutable once published, so a small in-process cache saves even the Redis round
// trip and the JSON.parse of a 400 KB document on every seat-map load.
const L1_MAX = 64;
const layoutL1 = new Map<string, { layout: SeatMapLayout; index: Map<string, number> }>();

function rememberLayout(layout: SeatMapLayout) {
  if (layoutL1.size >= L1_MAX) layoutL1.delete(layoutL1.keys().next().value!);
  const entry = { layout, index: new Map(layout.seats.map((s, i) => [s.seatId, i])) };
  layoutL1.set(layout.scheduleId, entry);
  return entry;
}

async function loadLayoutEntry(scheduleId: bigint) {
  const hit = layoutL1.get(scheduleId.toString());
  if (hit) return hit;

  const cached = await kv().get(keys.layout(scheduleId)).catch(() => null);
  if (cached) return rememberLayout(JSON.parse(cached) as SeatMapLayout);

  const rows = await db.$queryRaw<
    Array<{
      seat_id: bigint;
      label: string;
      row_label: string;
      seat_number: number;
      pos_x: number;
      pos_y: number;
      is_accessible: boolean;
      section_id: bigint;
      section_name: string;
      ticket_type_id: bigint;
      color_hex: string;
      price_minor: number;
    }>
  >`
    SELECT si.seat_id, s.label, s.row_label, s.seat_number, s.pos_x, s.pos_y, s.is_accessible,
           sec.id AS section_id, sec.name AS section_name,
           tt.id AS ticket_type_id, tt.color_hex, si.price_minor
      FROM seat_inventory si
      JOIN seat s         ON s.id = si.seat_id
      JOIN section sec    ON sec.id = s.section_id
      JOIN ticket_type tt ON tt.id = si.ticket_type_id
     WHERE si.schedule_id = ${scheduleId}
     ORDER BY si.id`;
  if (rows.length === 0) throw new NotFoundError("Seat map");

  const sectionIndex = new Map<string, number>();
  const layout: SeatMapLayout = { scheduleId: scheduleId.toString(), sections: [], seats: [], bounds: { width: 0, height: 0 } };
  for (const r of rows) {
    const sectionKey = r.section_id.toString();
    if (!sectionIndex.has(sectionKey)) {
      sectionIndex.set(sectionKey, layout.sections.length);
      layout.sections.push({ id: sectionKey, name: r.section_name, ticketTypeId: r.ticket_type_id.toString(), colorHex: r.color_hex, priceMinor: r.price_minor });
    }
    // Positional: index i here is character i of the status string. Ordered by seat_inventory.id,
    // which never changes for a schedule, so the pairing is stable forever.
    layout.seats.push({
      seatId: r.seat_id.toString(),
      label: r.label,
      row: r.row_label,
      number: r.seat_number,
      x: r.pos_x,
      y: r.pos_y,
      sectionIdx: sectionIndex.get(sectionKey)!,
      accessible: r.is_accessible,
    });
    layout.bounds.width = Math.max(layout.bounds.width, r.pos_x);
    layout.bounds.height = Math.max(layout.bounds.height, r.pos_y);
  }
  layout.bounds.width += 26;
  layout.bounds.height += 26;

  await kv().set(keys.layout(scheduleId), JSON.stringify(layout), LAYOUT_TTL).catch(() => undefined);
  return rememberLayout(layout);
}

export async function getLayout(scheduleId: bigint): Promise<SeatMapLayout> {
  return (await loadLayoutEntry(scheduleId)).layout;
}

/** seatId -> position in the layout (and in the status string / bitmap). */
export async function getSeatIndex(scheduleId: bigint): Promise<Map<string, number>> {
  return (await loadLayoutEntry(scheduleId)).index;
}

/** Build the packed status in one round trip, using the database clock for hold expiry. */
async function buildStatus(scheduleId: bigint): Promise<string> {
  // An expired hold reads as AVAILABLE even before the sweeper runs: every read path treats
  // held_until <= now() as free. The sweeper is a garbage collector, not a correctness mechanism.
  const [row] = await db.$queryRaw<Array<{ packed: string | null }>>`
    SELECT string_agg(
             CASE
               WHEN status = 'HELD' AND held_until <= now() THEN 'A'
               WHEN status = 'AVAILABLE' THEN 'A'
               WHEN status = 'HELD' THEN 'H'
               WHEN status = 'SOLD' THEN 'S'
               ELSE 'B'
             END, '' ORDER BY id) AS packed
      FROM seat_inventory
     WHERE schedule_id = ${scheduleId}`;
  if (!row?.packed) throw new NotFoundError("Seat map");
  return row.packed;
}

/** One bit per seat, 1 = taken. 500 bytes for 4,000 seats; MSB-first to match Redis GETBIT. */
export function statusToBitmap(status: string): Buffer {
  const bitmap = Buffer.alloc(Math.ceil(status.length / 8));
  for (let i = 0; i < status.length; i++) {
    if (status[i] !== "A") bitmap[i >> 3]! |= 1 << (7 - (i & 7));
  }
  return bitmap;
}

export async function getStatus(scheduleId: bigint): Promise<string> {
  const store = kv();
  const fresh = await store.get(keys.status(scheduleId)).catch(() => null);
  if (fresh) return fresh;

  // Try to become the single rebuilder.
  const gotLock = await store.setIfAbsent(keys.lock(scheduleId), "1", 5).catch(() => true);
  if (!gotLock) {
    const stale = await store.get(keys.stale(scheduleId)).catch(() => null);
    if (stale) return stale;
    // Cold start: nothing stale yet. Wait briefly once rather than piling onto the database.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const retry = await store.get(keys.status(scheduleId)).catch(() => null);
    if (retry) return retry;
    // Fall through: a slow response beats no response.
  }

  try {
    const packed = await buildStatus(scheduleId);
    await Promise.all([
      store.set(keys.status(scheduleId), packed, STATUS_TTL),
      // The stale copy must outlive the fresh one, or the fallback is empty exactly when needed.
      store.set(keys.stale(scheduleId), packed, STALE_TTL),
      // Re-baseline the fast-reject bitmap from the same snapshot.
      store.putBitmap(keys.bitmap(scheduleId), statusToBitmap(packed), BITMAP_TTL),
    ]).catch((err: Error) => logger.debug({ err: err.message }, "Seat map cache write failed"));
    return packed;
  } finally {
    if (gotLock) await store.del(keys.lock(scheduleId)).catch(() => undefined);
  }
}

export async function invalidateStatus(scheduleId: bigint): Promise<void> {
  await kv()
    .del(keys.status(scheduleId))
    .catch((err: Error) => logger.debug({ err: err.message }, "Status invalidation failed"));
}

export function bitmapKey(scheduleId: bigint): string {
  return keys.bitmap(scheduleId);
}

/** Tests reset in-process state between cases. */
export function clearLayoutCacheForTests() {
  layoutL1.clear();
}
