import type { SeatUpdate } from "@ticketforge/shared";
import type { Tx } from "./db.js";

/**
 * Transactional outbox. Nothing in a request path sends an email, publishes to a socket or calls a
 * refund API inside a transaction: it inserts one of these rows in the SAME transaction as the
 * state change. Either the seat is sold and the intent to notify is recorded, or neither is.
 * The worker then delivers at-least-once; every handler is idempotent.
 */
export type OutboxEvent =
  | { eventType: "seats.changed"; aggregate: "schedule"; aggregateId: string; payload: { scheduleId: string; updates: SeatUpdate[] } }
  | { eventType: "schedule.published"; aggregate: "schedule"; aggregateId: string; payload: { scheduleId: string; totalSeats: number } }
  | { eventType: "user.registered"; aggregate: "user"; aggregateId: string; payload: { userId: string } }
  | { eventType: "booking.confirmed"; aggregate: "booking"; aggregateId: string; payload: { bookingId: string } }
  /** The Refund row (status PENDING) is the durable intent; this event only triggers execution. */
  | { eventType: "refund.requested"; aggregate: "refund"; aggregateId: string; payload: { refundId: string } };

export type OutboxEventType = OutboxEvent["eventType"];

export async function enqueue(tx: Tx, ...events: OutboxEvent[]): Promise<void> {
  if (events.length === 0) return;
  await tx.outboxEvent.createMany({
    data: events.map((e) => ({ aggregate: e.aggregate, aggregateId: e.aggregateId, eventType: e.eventType, payload: e.payload })),
  });
}

/** Seat state changes for one schedule, as one outbox row (one broadcast batch). */
export function seatsChanged(scheduleId: bigint, rows: Array<{ seat_id: bigint; version: number }>, state: SeatUpdate[1]): OutboxEvent {
  return {
    eventType: "seats.changed",
    aggregate: "schedule",
    aggregateId: scheduleId.toString(),
    payload: { scheduleId: scheduleId.toString(), updates: rows.map((r) => [r.seat_id.toString(), state, r.version]) },
  };
}
