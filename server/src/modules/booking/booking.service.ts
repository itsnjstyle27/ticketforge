import { type BookingDetail, type BookingSummary, type CheckoutSession, computeRefund } from "@ticketforge/shared";
import { ConflictError, GoneError, NotFoundError } from "../../errors.js";
import { type Prisma, db, transaction } from "../../infra/db.js";
import { activeProvider, gatewayFor } from "../payment/gateway.js";
import { generateReference } from "./reference.js";

/**
 * Convert an ACTIVE hold into a PENDING_PAYMENT booking and open a gateway order.
 *
 * - The seats stay HELD until payment confirms; if payment never comes, the hold expires and the
 *   booking is marked FAILED by the reconciler.
 * - The amount is computed here from seat_inventory prices. The client never sends one: a
 *   client-supplied amount is a free-tickets vulnerability, so there is no field to tamper with.
 * - Booking.holdId is UNIQUE and the hold row is locked first, so pressing Pay twice returns the same
 *   booking and the same open gateway order instead of creating a second.
 */
export async function createCheckout(input: { holdId: bigint; userId: bigint }): Promise<CheckoutSession> {
  const { holdId, userId } = input;
  const provider = activeProvider();

  const prepared = await transaction(async (tx) => {
    const [hold] = await tx.$queryRaw<Array<{ id: bigint; user_id: bigint; schedule_id: bigint; status: string; seat_count: number; expires_at: Date; live: boolean }>>`
      SELECT id, user_id, schedule_id, status::text AS status, seat_count, expires_at, expires_at > now() AS live
        FROM seat_hold WHERE id = ${holdId} FOR UPDATE`;
    if (!hold || hold.user_id !== userId) throw new NotFoundError("Reservation");
    if (hold.status !== "ACTIVE" || !hold.live) throw new GoneError("This reservation has expired. Please choose your seats again.");

    const existing = await tx.booking.findUnique({
      where: { holdId },
      include: { payments: { where: { status: "CREATED", provider }, orderBy: { id: "desc" }, take: 1 } },
    });
    if (existing) {
      if (existing.status !== "PENDING_PAYMENT") throw new ConflictError("This reservation has already been processed", undefined, "ALREADY_PROCESSED");
      return { booking: existing, openOrderId: existing.payments[0]?.gatewayOrderId ?? null, holdExpiresAt: hold.expires_at };
    }

    // Re-read the seats rather than trusting hold.total_minor: it also proves the seats are still held.
    const seats = await tx.seatInventory.findMany({
      where: { holdId, status: "HELD" },
      orderBy: { id: "asc" },
      select: { seatId: true, priceMinor: true, seat: { select: { label: true } } },
    });
    if (seats.length !== hold.seat_count) throw new GoneError("Some seats in this reservation are no longer held. Please choose again.");
    const booking = await tx.booking.create({
      data: {
        reference: generateReference(),
        userId,
        holdId,
        scheduleId: hold.schedule_id,
        status: "PENDING_PAYMENT",
        totalMinor: seats.reduce((sum, s) => sum + s.priceMinor, 0),
        items: { create: seats.map((s) => ({ seatId: s.seatId, seatLabel: s.seat.label, priceMinor: s.priceMinor })) },
      },
    });
    return { booking, openOrderId: null, holdExpiresAt: hold.expires_at };
  });

  const { booking } = prepared;
  let orderId = prepared.openOrderId;
  if (!orderId) {
    // OUTSIDE the transaction: a third-party HTTP call inside one holds row locks for the duration of
    // someone else's network latency.
    const gateway = await gatewayFor(provider);
    const order = await gateway.createOrder({
      amountMinor: booking.totalMinor,
      currency: booking.currency,
      receipt: booking.reference,
      notes: { bookingId: booking.id.toString(), reference: booking.reference },
    });
    await db.payment.create({ data: { bookingId: booking.id, provider, gatewayOrderId: order.orderId, amountMinor: booking.totalMinor, currency: booking.currency } });
    orderId = order.orderId;
  }

  const [user, schedule] = await Promise.all([
    db.user.findUniqueOrThrow({ where: { id: userId }, select: { fullName: true, email: true } }),
    db.eventSchedule.findUniqueOrThrow({ where: { id: booking.scheduleId }, select: { event: { select: { title: true } } } }),
  ]);
  const gateway = await gatewayFor(provider);
  return {
    bookingId: booking.id.toString(),
    reference: booking.reference,
    totalMinor: booking.totalMinor,
    currency: booking.currency,
    provider: gateway.name,
    keyId: gateway.publicKey,
    gatewayOrderId: orderId,
    holdExpiresAt: prepared.holdExpiresAt.toISOString(),
    prefill: { name: user.fullName, email: user.email },
    description: schedule.event.title,
  };
}

const summarySelect = {
  id: true,
  reference: true,
  status: true,
  totalMinor: true,
  currency: true,
  createdAt: true,
  confirmedAt: true,
  cancelledAt: true,
  scheduleId: true,
  _count: { select: { items: true } },
  schedule: { select: { startsAt: true, event: { select: { title: true } }, venue: { select: { name: true, city: true } } } },
} satisfies Prisma.BookingSelect;

type SummaryRow = Prisma.BookingGetPayload<{ select: typeof summarySelect }>;

export function toSummary(b: SummaryRow): BookingSummary {
  return {
    id: b.id.toString(),
    reference: b.reference,
    status: b.status,
    totalMinor: b.totalMinor,
    currency: b.currency,
    createdAt: b.createdAt.toISOString(),
    confirmedAt: b.confirmedAt?.toISOString() ?? null,
    cancelledAt: b.cancelledAt?.toISOString() ?? null,
    scheduleId: b.scheduleId.toString(),
    eventTitle: b.schedule.event.title,
    startsAt: b.schedule.startsAt.toISOString(),
    venue: b.schedule.venue.name,
    city: b.schedule.venue.city,
    seatCount: b._count.items,
  };
}

/**
 * IDOR defence by construction: every user-facing read takes the user id and puts it IN the query,
 * so a wrong or someone else's id simply finds nothing (404, never 403, which would confirm the
 * booking exists). Admin reads are separately named functions, so an unscoped read is always
 * deliberate and greppable.
 */
export const bookingRepo = {
  listForUser(userId: bigint) {
    return db.booking.findMany({ where: { userId }, orderBy: { id: "desc" }, take: 100, select: summarySelect });
  },
  findForUser(id: bigint, userId: bigint) {
    return db.booking.findFirst({ where: { id, userId }, select: detailSelect });
  },
  findAsAdmin(id: bigint) {
    return db.booking.findUnique({ where: { id }, select: detailSelect });
  },
};

const detailSelect = {
  ...summarySelect,
  items: { orderBy: { id: "asc" }, select: { seatLabel: true, priceMinor: true } },
  tickets: { orderBy: { id: "asc" }, select: { id: true, seatLabel: true, qrPayload: true, scannedAt: true, voidedAt: true } },
  refunds: { orderBy: { id: "asc" }, select: { amountMinor: true, status: true, reason: true, createdAt: true } },
  hold: { select: { expiresAt: true, status: true } },
} satisfies Prisma.BookingSelect;

type DetailRow = Prisma.BookingGetPayload<{ select: typeof detailSelect }>;

export function toDetail(b: DetailRow): BookingDetail {
  const confirmed = b.status === "CONFIRMED";
  return {
    ...toSummary(b),
    items: b.items,
    tickets: b.tickets.map((t) => ({
      id: t.id.toString(),
      seatLabel: t.seatLabel,
      // The QR is a bearer credential: only shown while the ticket is actually valid.
      qrPayload: confirmed && !t.voidedAt ? t.qrPayload : null,
      scannedAt: t.scannedAt?.toISOString() ?? null,
      voidedAt: t.voidedAt?.toISOString() ?? null,
    })),
    refunds: b.refunds.map((r) => ({ amountMinor: r.amountMinor, status: r.status, reason: r.reason, createdAt: r.createdAt.toISOString() })),
    refundQuote: confirmed ? computeRefund({ totalMinor: b.totalMinor, eventStartsAt: b.schedule.startsAt }) : null,
    holdExpiresAt: b.status === "PENDING_PAYMENT" && b.hold?.status === "ACTIVE" ? b.hold.expiresAt.toISOString() : null,
  };
}

export async function listBookings(userId: bigint): Promise<BookingSummary[]> {
  return (await bookingRepo.listForUser(userId)).map(toSummary);
}

export async function getBooking(id: bigint, userId: bigint): Promise<BookingDetail> {
  const booking = await bookingRepo.findForUser(id, userId);
  if (!booking) throw new NotFoundError("Booking");
  return toDetail(booking);
}
