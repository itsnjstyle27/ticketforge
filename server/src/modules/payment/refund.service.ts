import { db, type Tx, transaction } from "../../infra/db.js";
import { logger } from "../../infra/logger.js";
import { enqueue } from "../../infra/outbox.js";
import { gatewayFor } from "./gateway.js";

/**
 * Refunds are two-phase. Inside the business transaction (confirmation, cancellation) we insert a
 * PENDING refund row plus an outbox event: the INTENT commits atomically with the decision. The
 * worker then EXECUTES it against the gateway, outside any transaction, retrying until it succeeds.
 * A refund inline would either hold locks across network latency or be lost to a crash after commit.
 */
export async function requestRefund(
  tx: Tx,
  input: { paymentId: bigint; bookingId: bigint; gatewayPaymentId: string; amountMinor: number; reason: string; idempotencyKey: string },
): Promise<void> {
  if (input.amountMinor <= 0) return;
  // The key is deterministic (orphan-<paymentId>, cancel-<bookingId>, ...): requesting the same refund
  // twice finds the first row instead of refunding twice.
  const [created] = await tx.$queryRaw<Array<{ id: bigint }>>`
    INSERT INTO refund (payment_id, booking_id, gateway_payment_id, idempotency_key, amount_minor, reason, status)
    VALUES (${input.paymentId}, ${input.bookingId}, ${input.gatewayPaymentId}, ${input.idempotencyKey}, ${input.amountMinor}, ${input.reason}, 'PENDING')
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id`;
  if (created) {
    await enqueue(tx, { eventType: "refund.requested", aggregate: "refund", aggregateId: created.id.toString(), payload: { refundId: created.id.toString() } });
  }
}

/** Worker side: execute one refund. Idempotent end to end (row status + gateway idempotency key). */
export async function executeRefund(refundId: bigint): Promise<"processed" | "pending" | "skipped"> {
  const refund = await db.refund.findUnique({ where: { id: refundId }, include: { payment: { select: { provider: true } } } });
  // A stored gatewayRefundId is no reason to stop: the worker may have died before recording the
  // result, and the gateway returns the refund it already made for this key.
  if (!refund || refund.status !== "PENDING") return "skipped";
  const gateway = await gatewayFor(refund.payment.provider);
  const result = await gateway.refund({
    paymentId: refund.gatewayPaymentId,
    amountMinor: refund.amountMinor,
    idempotencyKey: refund.idempotencyKey,
    reason: refund.reason,
  });
  if (result.status === "failed") throw new Error(`Gateway reported refund ${result.refundId} as failed`);
  await db.refund.update({ where: { id: refundId }, data: { gatewayRefundId: result.refundId } });
  if (result.status === "processed") {
    await markRefundProcessed(refund.id);
    logger.info({ refundId: refundId.toString(), amountMinor: refund.amountMinor, reason: refund.reason }, "Refund processed");
    return "processed";
  }
  return "pending"; // settles later via the refund.processed webhook
}

/** Record a settled refund and roll its effects up to the payment and the booking. */
export async function markRefundProcessed(refundId: bigint): Promise<void> {
  await transaction(async (tx) => {
    const [refund] = await tx.$queryRaw<Array<{ id: bigint; payment_id: bigint; booking_id: bigint; gateway_payment_id: string; status: string }>>`
      SELECT id, payment_id, booking_id, gateway_payment_id, status::text AS status FROM refund WHERE id = ${refundId} FOR UPDATE`;
    if (!refund || refund.status === "PROCESSED") return;
    await tx.refund.update({ where: { id: refundId }, data: { status: "PROCESSED", processedAt: new Date() } });

    // A second capture on the same order is refunded too, but it is not the payment this row records.
    const payment = await tx.payment.findUniqueOrThrow({ where: { id: refund.payment_id }, select: { amountMinor: true, gatewayPaymentId: true } });
    if (payment.gatewayPaymentId === refund.gateway_payment_id) {
      const refunded = await tx.refund.aggregate({ where: { gatewayPaymentId: refund.gateway_payment_id, status: "PROCESSED" }, _sum: { amountMinor: true } });
      const total = refunded._sum.amountMinor ?? 0;
      await tx.payment.update({ where: { id: refund.payment_id }, data: { status: total >= payment.amountMinor ? "REFUNDED" : "PARTIALLY_REFUNDED" } });
    }

    // CANCELLED -> REFUNDED once nothing is still pending for the booking. (Orphan refunds belong to
    // FAILED bookings, which are terminal and stay FAILED.)
    const pending = await tx.refund.count({ where: { bookingId: refund.booking_id, status: "PENDING" } });
    if (pending === 0) {
      await tx.booking.updateMany({ where: { id: refund.booking_id, status: "CANCELLED" }, data: { status: "REFUNDED" } });
    }
  });
}

export async function markRefundFailed(gatewayRefundId: string, reason: string): Promise<void> {
  const updated = await db.refund.updateMany({ where: { gatewayRefundId, status: "PENDING" }, data: { status: "FAILED" } });
  // A failed refund needs a human: a customer is owed money. This is an alerting condition.
  if (updated.count > 0) logger.error({ gatewayRefundId, reason }, "REFUND FAILED at the gateway: manual follow-up required");
}
