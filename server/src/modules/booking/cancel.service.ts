import { type BookingStatus, type CancelResult, computeRefund } from "@ticketforge/shared";
import { ConflictError, NotFoundError } from "../../errors.js";
import { transaction } from "../../infra/db.js";
import { logger } from "../../infra/logger.js";
import { enqueue, seatsChanged } from "../../infra/outbox.js";
import { audit } from "../admin/audit.js";
import { requestRefund } from "../payment/refund.service.js";
import { assertTransition } from "./state-machine.js";

/**
 * Cancel a confirmed booking: seats back to inventory, tickets voided, refund requested. One
 * transaction, so a cancelled ticket can never remain scannable (a fraud vector otherwise).
 *
 * Seats return IMMEDIATELY, before the refund settles: a gateway refund can take days, and holding
 * sellable inventory hostage to it for an event that may be tomorrow wastes seats. The refund is a
 * tracked row retried until it succeeds; the residual risk (a refund failing permanently after the
 * seat resold) is a support case, not a correctness violation, and the cheaper failure.
 *
 * Admins may override the policy window (goodwill, event cancellation) and always refund in full.
 */
export async function cancelBooking(input: { bookingId: bigint; actorId: bigint; admin?: { reason: string; ip?: string } }): Promise<CancelResult> {
  const { bookingId, actorId, admin } = input;
  const result = await transaction(async (tx) => {
    // Lock order: booking, then seats ORDER BY id, then tickets.
    const [booking] = await tx.$queryRaw<Array<{ id: bigint; user_id: bigint; status: BookingStatus; total_minor: number; schedule_id: bigint; reference: string }>>`
      SELECT id, user_id, status::text AS status, total_minor, schedule_id, reference FROM booking WHERE id = ${bookingId} FOR UPDATE`;
    if (!booking || (!admin && booking.user_id !== actorId)) throw new NotFoundError("Booking");
    if (booking.status !== "CONFIRMED") {
      throw new ConflictError(`Only confirmed bookings can be cancelled (this one is ${booking.status.toLowerCase().replace("_", " ")})`, undefined, "NOT_CANCELLABLE");
    }
    assertTransition(booking.status, "CANCELLED");

    const schedule = await tx.eventSchedule.findUniqueOrThrow({ where: { id: booking.schedule_id }, select: { startsAt: true } });
    const decision = computeRefund({ totalMinor: booking.total_minor, eventStartsAt: schedule.startsAt });
    if (!decision.allowed && !admin) throw new ConflictError(decision.reason, undefined, "CANCELLATION_CLOSED");
    const refundMinor = admin ? booking.total_minor : decision.refundMinor;

    const seats = await tx.$queryRaw<Array<{ id: bigint }>>`
      SELECT si.id
        FROM seat_inventory si
        JOIN booking_item bi ON bi.id = si.booking_item_id
       WHERE bi.booking_id = ${bookingId} AND si.status = 'SOLD'
       ORDER BY si.id
         FOR UPDATE OF si`;
    const released = await tx.$queryRaw<Array<{ seat_id: bigint; version: number }>>`
      UPDATE seat_inventory
         SET status = 'AVAILABLE', booking_item_id = NULL, version = version + 1, updated_at = now()
       WHERE id = ANY(${seats.map((s) => s.id)}::bigint[]) AND status = 'SOLD'
      RETURNING seat_id, version`;

    await tx.eventSchedule.update({ where: { id: booking.schedule_id }, data: { soldSeats: { decrement: released.length } } });
    await tx.booking.update({
      where: { id: bookingId },
      data: { status: "CANCELLED", cancelledAt: new Date(), cancelReason: admin ? admin.reason : decision.reason },
    });
    await tx.ticket.updateMany({ where: { bookingId, voidedAt: null }, data: { voidedAt: new Date() } });

    const captured = await tx.payment.findMany({
      where: { bookingId, status: { in: ["CAPTURED", "PARTIALLY_REFUNDED"] }, gatewayPaymentId: { not: null } },
      orderBy: { id: "asc" },
      include: { refunds: { select: { gatewayPaymentId: true } } },
    });
    // On a confirmed booking, a payment with a refund is a duplicate that is already going back.
    const payment = captured.find((p) => p.refunds.every((r) => r.gatewayPaymentId !== p.gatewayPaymentId));
    if (payment?.gatewayPaymentId && refundMinor > 0) {
      await requestRefund(tx, {
        paymentId: payment.id,
        bookingId,
        gatewayPaymentId: payment.gatewayPaymentId,
        amountMinor: refundMinor,
        reason: admin ? `admin_cancellation: ${admin.reason}`.slice(0, 255) : decision.reason,
        idempotencyKey: `cancel-${bookingId}`,
      });
    } else {
      // Nothing to refund (outside every refund tier but cancelled by an admin with no payment):
      // the booking is settled as it stands.
      logger.warn({ bookingId: bookingId.toString() }, "Cancelled booking has no refundable payment");
    }

    if (released.length > 0) await enqueue(tx, seatsChanged(booking.schedule_id, released, "A"));
    if (admin) {
      await audit(tx, {
        actorId,
        action: "BOOKING_CANCEL",
        entityType: "booking",
        entityId: bookingId.toString(),
        before: { status: booking.status, ownerId: booking.user_id },
        after: { status: "CANCELLED", refundMinor, reason: admin.reason, overridePolicy: !decision.allowed },
        ipAddress: admin.ip,
      });
    }
    return { reference: booking.reference, seatsReleased: released.length, refundMinor, policy: admin ? "Cancelled by TicketForge support (full refund)" : decision.reason };
  });
  logger.info({ bookingId: bookingId.toString(), ...result }, "Booking cancelled");
  return result;
}
