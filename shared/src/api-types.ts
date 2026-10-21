import type { BookingStatus, RefundDecision } from "./booking-policy.js";
import type { Availability } from "./seat-status.js";

/** Every error response has this shape; `requestId` is what a user reads off the screen for support. */
export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
    requestId: string;
  };
}

export type Role = "USER" | "ADMIN";

export interface PublicUser {
  id: string;
  email: string;
  fullName: string;
  role: Role;
  emailVerified: boolean;
}

export interface AuthResponse {
  user: PublicUser;
  accessToken: string;
  accessTokenExpiresAt: string;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

// ---- Catalog ----------------------------------------------------------------------------------

export interface EventListItem {
  scheduleId: string;
  title: string;
  slug: string;
  category: string;
  bannerUrl: string | null;
  venue: string;
  city: string;
  startsAt: string;
  salesOpenAt: string;
  fromPriceMinor: number;
  currency: string;
  availability: Availability;
}

export interface TicketTypeView {
  id: string;
  name: string;
  priceMinor: number;
  currency: string;
  colorHex: string;
}

export type ScheduleStatus = "DRAFT" | "ON_SALE" | "CLOSED" | "CANCELLED";

export interface ScheduleDetail {
  scheduleId: string;
  status: ScheduleStatus;
  startsAt: string;
  endsAt: string;
  salesOpenAt: string;
  availability: Availability;
  event: { id: string; title: string; slug: string; description: string; category: string; bannerUrl: string | null };
  venue: { id: string; name: string; city: string; address: string };
  ticketTypes: TicketTypeView[];
  otherSchedules: Array<{ scheduleId: string; startsAt: string; venue: string; city: string }>;
  serverTime: string;
}

// ---- Seat map ---------------------------------------------------------------------------------

export interface SeatMapSection {
  id: string;
  name: string;
  ticketTypeId: string;
  colorHex: string;
  priceMinor: number;
}

export interface SeatMapSeat {
  seatId: string;
  label: string;
  row: string;
  number: number;
  x: number;
  y: number;
  sectionIdx: number;
  accessible: boolean;
}

/**
 * The static half of the seat map. Index i in `seats` is character i of the status string; the
 * order is seat_inventory.id, which never changes for a schedule.
 */
export interface SeatMapLayout {
  scheduleId: string;
  sections: SeatMapSection[];
  seats: SeatMapSeat[];
  bounds: { width: number; height: number };
}

export interface SeatMapResponse {
  layout: SeatMapLayout;
  /** Packed status, one char per seat (A/H/S/B). */
  status: string;
  /** Seats held by the caller's active hold, rendered as "your selection" rather than "taken". */
  myHold: HoldView | null;
  serverTime: string;
}

export interface SeatStatusResponse {
  status: string;
  serverTime: string;
}

// ---- Holds, bookings, payments -----------------------------------------------------------------

export interface HoldSeat {
  seatId: string;
  label: string;
  priceMinor: number;
}

export interface HoldView {
  holdId: string;
  scheduleId: string;
  expiresAt: string;
  /** Countdown renders against server time: device clocks are routinely minutes off. */
  serverTime: string;
  totalMinor: number;
  seats: HoldSeat[];
}

export type PaymentProviderName = "mock" | "razorpay";

export interface CheckoutSession {
  bookingId: string;
  reference: string;
  totalMinor: number;
  currency: string;
  provider: PaymentProviderName;
  /** Publishable key only; the secret never leaves the server. */
  keyId: string;
  gatewayOrderId: string;
  holdExpiresAt: string;
  prefill: { name: string; email: string };
  description: string;
}

export interface PaymentVerifyResponse {
  bookingId: string;
  reference: string;
  status: BookingStatus;
}

export interface MockPaymentResult {
  outcome: "success" | "failure";
  razorpay_order_id: string;
  razorpay_payment_id: string;
  razorpay_signature: string | null;
  errorDescription: string | null;
}

export interface BookingSummary {
  id: string;
  reference: string;
  status: BookingStatus;
  totalMinor: number;
  currency: string;
  createdAt: string;
  confirmedAt: string | null;
  cancelledAt: string | null;
  scheduleId: string;
  eventTitle: string;
  startsAt: string;
  venue: string;
  city: string;
  seatCount: number;
}

export interface TicketView {
  id: string;
  seatLabel: string;
  /** Present only while the ticket is valid (booking confirmed, not voided). */
  qrPayload: string | null;
  scannedAt: string | null;
  voidedAt: string | null;
}

export interface RefundView {
  amountMinor: number;
  status: "PENDING" | "PROCESSED" | "FAILED";
  reason: string;
  createdAt: string;
}

export interface BookingDetail extends BookingSummary {
  items: Array<{ seatLabel: string; priceMinor: number }>;
  tickets: TicketView[];
  refunds: RefundView[];
  /** What cancelling now would refund (null unless the booking is CONFIRMED). */
  refundQuote: RefundDecision | null;
  holdExpiresAt: string | null;
}

export interface CancelResult {
  reference: string;
  seatsReleased: number;
  refundMinor: number;
  policy: string;
}

// ---- Admin ------------------------------------------------------------------------------------

export interface AdminScheduleRow {
  scheduleId: string;
  title: string;
  venue: string;
  city: string;
  startsAt: string;
  salesOpenAt: string;
  status: ScheduleStatus;
  totalSeats: number;
  soldSeats: number;
  revenueMinor: number;
}

export interface ScheduleDashboard {
  scheduleId: string;
  title: string;
  startsAt: string;
  seats: { total: number; available: number; held: number; sold: number; blocked: number };
  revenueMinor: number;
  lastHour: { holds: number; converted: number; expired: number; released: number; conversionRate: number | null };
  /** sold_seats (denormalised) vs COUNT(*) of SOLD rows. Any drift is a bug worth seeing. */
  counterDrift: number;
  activeHolds: Array<{ holdId: string; user: string; seatCount: number; expiresAt: string; paymentInFlight: boolean }>;
  holdsPerUserTop: Array<{ user: string; holds: number; seats: number }>;
  serverTime: string;
}

export interface OpsStatus {
  worker: { lastBeatAt: string | null; ageSeconds: number | null; info: Record<string, unknown> | null };
  outbox: { pending: number; deadLettered: number; oldestPendingAgeSeconds: number | null };
  deadLetters: Array<{ id: string; eventType: string; attempts: number; lastError: string | null; createdAt: string }>;
  pendingRefunds: number;
  realtime: { connectedSockets: number };
  cache: { backend: "redis" | "memory"; healthy: boolean };
}

export interface AuditEntry {
  id: string;
  actor: string | null;
  action: string;
  entityType: string;
  entityId: string;
  before: unknown;
  after: unknown;
  ipAddress: string | null;
  createdAt: string;
}

export interface AdminBookingRow extends BookingSummary {
  customer: { name: string; email: string };
}

export interface VenueView {
  id: string;
  name: string;
  city: string;
  address: string;
  capacity: number;
  sections: Array<{ id: string; name: string; seatCount: number }>;
}

export type ScanResult =
  | { valid: true; seatLabel: string; reference: string; holderName: string; eventTitle: string }
  | { valid: false; reason: string; severity: "info" | "warning" | "alert" };
