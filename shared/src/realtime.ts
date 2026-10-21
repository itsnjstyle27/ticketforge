import type { SeatStateChar } from "./seat-status.js";

/** Socket.IO event names, shared so a typo is a compile error on both ends. */
export const WS_EVENTS = {
  subscribe: "schedule:subscribe",
  unsubscribe: "schedule:unsubscribe",
  seats: "seats:update",
  /** The server may have missed events (bus reconnect): fetch a fresh status snapshot. */
  resync: "seats:resync",
} as const;

/**
 * One seat change: [seatId, state, version]. `version` is seat_inventory.version after the change,
 * so a client can discard a delta older than one it has already applied.
 */
export type SeatUpdate = [seatId: string, state: SeatStateChar, version: number];

export interface SeatsUpdateMessage {
  scheduleId: string;
  /**
   * Per-connection sequence for this schedule. A gap means updates were dropped (slow client,
   * volatile emit under backpressure, reconnect) and the client must re-fetch the status snapshot.
   */
  seq: number;
  updates: SeatUpdate[];
  at: number;
}

/** Most rooms one socket may join; a client in thousands of rooms makes every broadcast expensive. */
export const MAX_ROOMS_PER_SOCKET = 5;
