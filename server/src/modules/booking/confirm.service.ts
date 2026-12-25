import type { BookingStatus } from "@ticketforge/shared";
import { NotFoundError, PaymentRequiredError } from "../../errors.js";
import { type Prisma, type Tx, db, transaction } from "../../infra/db.js";
import { logger } from "../../infra/logger.js";
import { paymentOutcomes } from "../../infra/metrics.js";
import { enqueue, seatsChanged } from "../../infra/outbox.js";
import { type GatewayPayment, gatewayFor } from "../payment/gateway.js";
import { requestRefund } from "../payment/refund.service.js";
import { signQrPayload } from "../ticket/qr.js";
import { assertTransition } from "./state-machine.js";

export type ConfirmOutcome = "confirmed" | "replayed" | "duplicate_refunded" | "orphaned_refunded" | "amount_mismatch";

export interface ConfirmResult {
  bookingId: bigint;
  reference: string;
  status: BookingStatus;
  outcome: ConfirmOutcome;
}

type LockedBooking = {
  id: bigint;
  reference: string;
  status: BookingStatus;
  total_minor: number;
  currency: string;
  hold_id: bigint | null;
  schedule_id: bigint;
};

/**
 * Confirm a booking after a captured payment.
 *
 * Called from three places that may run at the same moment on different API instances: the browser
 * callback (fast, unreliable), the gateway webhook (reliable, possibly late or duplicated) and the
 * reconciler (the pull-based safety net). Push for latency, pull for the guarantee; all three converge
 * here, so this must be genuinely idempotent, not usually idempotent.
 *
 * IDEMPOTENCE: rows are locked in the global order (hold, payment, booking, seats ORDER BY id). The
 * winner does the work; a concurrent caller blocks, then under READ COMMITTED re-reads the committed
 * row, sees CONFIRMED and returns the same answer. The check happens while holding the lock, so it is
 * not a check-then-act race.
 *
 * MONEY IS NEVER SILENTLY KEPT: every path where a capture cannot become a confirmed booking (seats
 * lost, booking already failed or cancelled, amount mismatch, duplicate payment) commits a refund
 * intent in the same transaction. Errors for those cases are raised only AFTER the commit; throwing
 * inside the transaction would roll the refund intent back with everything else.
 */
export async function confirmBooking(input: { gatewayOrderId: string; gatewayPaymentId: string; source: "client" | "webhook" | "reconciler" }): Promise<ConfirmResult> {
  const { gatewayOrderId, gatewayPaymentId, source } = input;
  const known = await db.payment.findUnique({
    where: { gatewayOrderId },
    select: { id: true, provider: true, booking: { select: { holdId: true } } },
  });
  if (!known) throw new NotFoundError("Payment");
  const gateway = await gatewayFor(known.provider);

  // GROUND TRUTH, before any state change and outside the transaction (a network call inside one
  // would hold row locks for the duration of someone else's latency). Neither the browser nor the
  // webhook body is authoritative about whether money moved; only the gateway's record is.
  let gp: GatewayPayment = await gateway.fetchPayment(gatewayPaymentId);
  if (gp.orderId !== gatewayOrderId) {
    logger.error({ gatewayOrderId, gatewayPaymentId, actualOrder: gp.orderId, source }, "SECURITY: payment does not belong to this order");
    throw new PaymentRequiredError("Payment does not belong to this order");
  }
  if (gp.status === "authorized") gp = await gateway.capturePayment(gp.id, gp.amountMinor, gp.currency);
  if (gp.status === "failed" || gp.status === "created") {
    paymentOutcomes.inc({ outcome: "failed" });
    throw new PaymentRequiredError(gp.errorDescription ?? `Payment not captured (status: ${gp.status})`);
  }

  const result = await transaction(
    async (tx) => {
      if (known.booking.holdId !== null) {
        await tx.$queryRaw`SELECT id FROM seat_hold WHERE id = ${known.booking.holdId} FOR UPDATE`;
      }
      const [payment] = await tx.$queryRaw<Array<{ id: bigint; booking_id: bigint; status: string; gateway_payment_id: string | null }>>`
        SELECT id, booking_id, status::text AS status, gateway_payment_id FROM payment WHERE id = ${known.id} FOR UPDATE`;
      if (!payment) throw new NotFoundError("Payment");
      const [booking] = await tx.$queryRaw<LockedBooking[]>`
        SELECT id, reference, status::text AS status, total_minor, currency, hold_id, schedule_id
          FROM booking WHERE id = ${payment.booking_id} FOR UPDATE`;
      if (!booking) throw new NotFoundError("Booking");

      const done = (outcome: ConfirmOutcome, status: BookingStatus = booking.status): ConfirmResult => ({ bookingId: booking.id, reference: booking.reference, status, outcome });
      const recordCapture = () =>
        tx.payment.update({
          where: { id: payment.id },
          data: {
            status: payment.status === "CREATED" || payment.status === "FAILED" ? (gp.status === "refunded" ? "REFUNDED" : "CAPTURED") : undefined,
            gatewayPaymentId: payment.gateway_payment_id ?? gatewayPaymentId,
            capturedAt: payment.gateway_payment_id ? undefined : new Date(),
            lastError: null,
            rawPayload: gp as unknown as Prisma.InputJsonValue,
          },
        });
      const refundAll = async (reason: string, key: string) => {
        // Already refunded at the gateway (a late duplicate delivery): nothing left to return.
        if (gp.status !== "captured") return;
        await requestRefund(tx, { paymentId: payment.id, bookingId: booking.id, gatewayPaymentId, amountMinor: gp.amountMinor, reason, idempotencyKey: `${key}-${gatewayPaymentId}` });
      };

      // ---- Idempotence check, inside the lock ----
      if (booking.status === "CONFIRMED") {
        if (payment.gateway_payment_id === gatewayPaymentId) return done("replayed");
        // A second, different capture for a booking that is already paid (two tabs, two orders).
        if (payment.gateway_payment_id === null) await recordCapture();
        await refundAll("duplicate_payment", "duplicate");
        return done("duplicate_refunded");
      }

      if (booking.status !== "PENDING_PAYMENT") {
        // FAILED / CANCELLED / REFUNDED: its seats went back to inventory and may belong to someone
        // else, so it is never resurrected (the state machine forbids it). The money goes back.
        await recordCapture();
        await refundAll("payment_after_booking_closed", "orphan");
        return done("orphaned_refunded");
      }

      // Refunded at the gateway before we confirmed it (from the provider's dashboard, say): the
      // customer has the money back, so no tickets.
      if (gp.status === "refunded") {
        await recordCapture();
        await failBookingAndRelease(tx, booking);
        return done("orphaned_refunded", "FAILED");
      }

      // ---- Amount verification against the gateway's own record ----
      // The client never sent an amount (there is no field to tamper with) and the order was created
      // for the server-computed total. A mismatch means tampering or a bug: refund, never confirm.
      if (gp.amountMinor !== booking.total_minor || gp.currency !== booking.currency) {
        logger.error({ bookingId: booking.id.toString(), expected: booking.total_minor, received: gp.amountMinor, currency: gp.currency }, "SECURITY: payment amount mismatch");
        await recordCapture();
        await refundAll("amount_mismatch", "mismatch");
        await failBookingAndRelease(tx, booking);
        return done("amount_mismatch", "FAILED");
      }

      // ---- Lock the seats. ORDER BY id: the rule is global or it is worthless. ----
      const seats = await tx.$queryRaw<Array<{ id: bigint; seat_id: bigint; status: string }>>`
        SELECT id, seat_id, status::text AS status FROM seat_inventory WHERE hold_id = ${booking.hold_id} ORDER BY id FOR UPDATE`;
      const items = await tx.bookingItem.findMany({ where: { bookingId: booking.id }, orderBy: { id: "asc" } });
      const held = new Map(seats.filter((s) => s.status === "HELD").map((s) => [s.seat_id.toString(), s.id]));
      const lost = items.filter((i) => !held.has(i.seatId.toString()));

      // ---- THE CRITICAL FAILURE CASE: captured money, seats no longer ours ----
      // Rare (the hold expired and another buyer reclaimed a seat inline, or support force-released
      // it). Never confirm seats someone else owns; never keep the money.
      if (lost.length > 0 || booking.hold_id === null) {
        logger.error({ bookingId: booking.id.toString(), paymentId: gatewayPaymentId, expected: items.length, stillHeld: held.size }, "CRITICAL: paid booking lost its seats; auto-refunding");
        await recordCapture();
        await refundAll("seats_released_before_payment", "orphan");
        await failBookingAndRelease(tx, booking);
        return done("orphaned_refunded", "FAILED");
      }

      // ---- THE TRANSITION: HELD -> SOLD ----
      // A hold past its expiry that nobody reclaimed is still ours: the customer paid and the seat is
      // free, so honouring the payment is the right outcome. Each row is paired with its booking item
      // (chk_sold_consistency requires booking_item_id on every SOLD row).
      assertTransition(booking.status, "CONFIRMED");
      const sold = await tx.$queryRaw<Array<{ seat_id: bigint; version: number }>>`
        UPDATE seat_inventory si
           SET status = 'SOLD', booking_item_id = m.item_id, hold_id = NULL, held_until = NULL,
               version = si.version + 1, updated_at = now()
          FROM unnest(${items.map((i) => held.get(i.seatId.toString())!)}::bigint[], ${items.map((i) => i.id)}::bigint[]) AS m(inv_id, item_id)
         WHERE si.id = m.inv_id AND si.status = 'HELD' AND si.hold_id = ${booking.hold_id}
        RETURNING si.seat_id, si.version`;
      if (sold.length !== items.length) throw new Error(`INVARIANT VIOLATION: sold ${sold.length} of ${items.length} locked seats`);

      await tx.seatHold.update({ where: { id: booking.hold_id }, data: { status: "CONVERTED" } });
      await recordCapture();
      await tx.booking.update({ where: { id: booking.id }, data: { status: "CONFIRMED", confirmedAt: new Date() } });
      await tx.ticket.createMany({
        data: items.map((item) => ({
          bookingId: booking.id,
          bookingItemId: item.id,
          seatLabel: item.seatLabel,
          qrPayload: signQrPayload({ bookingId: booking.id, itemId: item.id, scheduleId: booking.schedule_id }),
        })),
      });
      await tx.eventSchedule.update({ where: { id: booking.schedule_id }, data: { soldSeats: { increment: items.length } } });
      await enqueue(tx, seatsChanged(booking.schedule_id, sold, "S"), {
        eventType: "booking.confirmed",
        aggregate: "booking",
        aggregateId: booking.id.toString(),
        payload: { bookingId: booking.id.toString() },
      });
      return done("confirmed", "CONFIRMED");
    },
    { timeoutMs: 15_000 },
  );

  paymentOutcomes.inc({ outcome: result.outcome });
  logger.info({ bookingId: result.bookingId.toString(), outcome: result.outcome, source }, "Payment confirmation processed");
  if (result.outcome === "orphaned_refunded" || result.outcome === "amount_mismatch") {
    throw new PaymentRequiredError("Your seats could not be confirmed for this payment. A full refund has been initiated.", {
      reference: result.reference,
      outcome: result.outcome,
    });
  }
  return result;
}

/** Fail a pending booking and return whatever its hold still owns. Caller holds the hold+booking locks. */
async function failBookingAndRelease(tx: Tx, booking: LockedBooking) {
  assertTransition(booking.status, "FAILED");
  await tx.booking.update({ where: { id: booking.id }, data: { status: "FAILED", failedAt: new Date() } });
  if (booking.hold_id === null) return;
  const rows = await tx.$queryRaw<Array<{ id: bigint }>>`
    SELECT id FROM seat_inventory WHERE hold_id = ${booking.hold_id} AND status = 'HELD' ORDER BY id FOR UPDATE`;
  const released = await tx.$queryRaw<Array<{ seat_id: bigint; version: number }>>`
    UPDATE seat_inventory
       SET status = 'AVAILABLE', hold_id = NULL, held_until = NULL, version = version + 1, updated_at = now()
     WHERE id = ANY(${rows.map((r) => r.id)}::bigint[]) AND status = 'HELD' AND hold_id = ${booking.hold_id}
    RETURNING seat_id, version`;
  await tx.seatHold.updateMany({ where: { id: booking.hold_id, status: "ACTIVE" }, data: { status: "RELEASED", releasedAt: new Date() } });
  if (released.length > 0) await enqueue(tx, seatsChanged(booking.schedule_id, released, "A"));
}
