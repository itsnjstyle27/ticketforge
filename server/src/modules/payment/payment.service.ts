import { db } from "../../infra/db.js";
import { logger } from "../../infra/logger.js";
import { paymentOutcomes } from "../../infra/metrics.js";

/**
 * A failed attempt does not fail the booking: the customer can retry inside the same checkout until
 * the hold expires (then the reconciler marks it FAILED). We record what happened for support.
 * Conditional on status CREATED, so a late failure event can never overwrite a capture.
 */
export async function recordPaymentFailure(input: { gatewayOrderId: string; gatewayPaymentId: string; reason: string }) {
  const updated = await db.payment.updateMany({
    where: { gatewayOrderId: input.gatewayOrderId, status: "CREATED" },
    data: { lastError: input.reason.slice(0, 500) },
  });
  if (updated.count > 0) {
    paymentOutcomes.inc({ outcome: "failed" });
    logger.info({ gatewayOrderId: input.gatewayOrderId, gatewayPaymentId: input.gatewayPaymentId, reason: input.reason }, "Payment attempt failed");
  }
}

/** The payment row for an order, scoped to its owner (404 for anyone else's order). */
export function findOwnedPayment(gatewayOrderId: string, userId: bigint) {
  return db.payment.findFirst({
    where: { gatewayOrderId, booking: { userId } },
    select: { id: true, provider: true, status: true, bookingId: true },
  });
}
