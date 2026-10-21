import { type SeatStateChar, type SeatUpdate, type SeatsUpdateMessage, WS_EVENTS } from "@ticketforge/shared";
import { wsDroppedDeltas } from "../infra/metrics.js";
import { realtime, roomFor } from "./socket.js";

/**
 * Batched, coalesced seat broadcasts.
 *
 * One message per seat change is a mistake that only shows up under load: hundreds of holds per
 * second times 20,000 clients is a message storm that saturates the network before the database
 * notices. Updates are collected for 100 ms (below what people perceive; above ~250 ms a map feels
 * laggy), keyed by seat so A -> H -> A inside one window sends only the final state.
 *
 * Backpressure: a client whose send buffer is already deep (slow phone, bad network) is skipped for
 * this batch instead of buffering without bound. The per-room sequence number still advances, so
 * on its next message the client sees the gap and re-fetches the status snapshot.
 */
const FLUSH_MS = 100;
const MAX_BUFFERED_PACKETS = 64;

const pending = new Map<string, Map<string, [SeatStateChar, number]>>();
const sequence = new Map<string, number>();
let timer: NodeJS.Timeout | null = null;

/** engine.io keeps unsent packets in `writeBuffer` (typed private, stable for years). */
function bufferedPackets(conn: unknown): number {
  return (conn as { writeBuffer?: unknown[] }).writeBuffer?.length ?? 0;
}

export function queueSeatUpdates(scheduleId: string, updates: SeatUpdate[]) {
  let bucket = pending.get(scheduleId);
  if (!bucket) pending.set(scheduleId, (bucket = new Map()));
  for (const [seatId, state, version] of updates) {
    const current = bucket.get(seatId);
    // Keep the newest version: events can arrive out of order across retries.
    if (!current || version >= current[1]) bucket.set(seatId, [state, version]);
  }
  timer ??= setTimeout(flush, FLUSH_MS);
}

function flush() {
  timer = null;
  const io = realtime();
  if (!io) {
    pending.clear();
    return;
  }
  for (const [scheduleId, seats] of pending) {
    const room = roomFor(scheduleId);
    const seq = (sequence.get(scheduleId) ?? 0) + 1;
    sequence.set(scheduleId, seq);
    const members = io.of("/").adapter.rooms.get(room);
    if (!members || members.size === 0) continue;

    const slow: string[] = [];
    for (const id of members) {
      const socket = io.of("/").sockets.get(id);
      if (socket && bufferedPackets(socket.conn) > MAX_BUFFERED_PACKETS) slow.push(id);
    }
    if (slow.length > 0) wsDroppedDeltas.inc(slow.length);

    const message: SeatsUpdateMessage = {
      scheduleId,
      seq,
      updates: Array.from(seats, ([seatId, [state, version]]) => [seatId, state, version]),
      at: Date.now(),
    };
    io.local.to(room).except(slow).emit(WS_EVENTS.seats, message);
  }
  pending.clear();
}

/** After a bus reconnect this node may have missed events: tell every subscribed client to re-sync. */
export function requestResyncAll() {
  const io = realtime();
  if (!io) return;
  for (const room of io.of("/").adapter.rooms.keys()) {
    if (room.startsWith("schedule:")) io.local.to(room).emit(WS_EVENTS.resync, { scheduleId: room.slice("schedule:".length) });
  }
}
