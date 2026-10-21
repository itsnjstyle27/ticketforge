/**
 * Booking lifecycle and refund policy: pure rules, shared so the client can preview exactly what
 * the server will decide. The server is still the only authority; the client copy is a display aid.
 */
export const BOOKING_STATUSES = ["PENDING_PAYMENT", "CONFIRMED", "FAILED", "CANCELLED", "REFUNDED"] as const;
export type BookingStatus = (typeof BOOKING_STATUSES)[number];

/**
 * Legal transitions. Everything absent is impossible by construction:
 * - CONFIRMED never returns to PENDING_PAYMENT (a dispute is a refund, not an un-confirm);
 * - FAILED and CANCELLED never become CONFIRMED (their seats are back in inventory and may
 *   belong to someone else; a late capture against them is refunded instead);
 * - FAILED and REFUNDED are terminal.
 */
export const LEGAL_BOOKING_TRANSITIONS: Readonly<Record<BookingStatus, readonly BookingStatus[]>> = {
  PENDING_PAYMENT: ["CONFIRMED", "FAILED"],
  CONFIRMED: ["CANCELLED"],
  FAILED: [],
  CANCELLED: ["REFUNDED"],
  REFUNDED: [],
};

/** Re-applying the current state is allowed: confirmation runs twice by design (client + webhook). */
export function canTransition(from: BookingStatus, to: BookingStatus): boolean {
  return from === to || LEGAL_BOOKING_TRANSITIONS[from].includes(to);
}

export function isTerminal(status: BookingStatus): boolean {
  return LEGAL_BOOKING_TRANSITIONS[status].length === 0;
}

export interface RefundDecision {
  allowed: boolean;
  refundMinor: number;
  feeMinor: number;
  /** Fraction of the total refunded, 0..1. */
  ratio: number;
  reason: string;
}

/** Tiered by notice given. Keep every percentage here so a policy change is one edit. */
export const REFUND_TIERS = [
  { minHours: 168, ratio: 1, label: "Full refund (7+ days notice)" },
  { minHours: 72, ratio: 0.75, label: "75% refund (3-7 days notice)" },
  { minHours: 24, ratio: 0.5, label: "50% refund (1-3 days notice)" },
] as const;

export function computeRefund(input: { totalMinor: number; eventStartsAt: Date; now?: Date }): RefundDecision {
  const now = input.now ?? new Date();
  const hoursUntil = (input.eventStartsAt.getTime() - now.getTime()) / 3_600_000;
  if (hoursUntil < 0) {
    return { allowed: false, refundMinor: 0, feeMinor: 0, ratio: 0, reason: "The event has already taken place" };
  }
  const tier = REFUND_TIERS.find((t) => hoursUntil >= t.minHours);
  if (!tier) {
    return { allowed: false, refundMinor: 0, feeMinor: 0, ratio: 0, reason: "Cancellation closes 24 hours before the event" };
  }
  // Floor, never round: rounding a 50% refund of an odd amount up refunds a paisa we never took.
  // Always round in the direction that cannot create money.
  const refundMinor = Math.floor(input.totalMinor * tier.ratio);
  return { allowed: true, refundMinor, feeMinor: input.totalMinor - refundMinor, ratio: tier.ratio, reason: tier.label };
}
