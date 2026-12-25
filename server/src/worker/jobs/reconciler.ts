import { AppError } from "../../errors.js";
import { db } from "../../infra/db.js";
import { logger } from "../../infra/logger.js";
import { confirmBooking } from "../../modules/booking/confirm.service.js";
import { gatewayFor } from "../../modules/payment/gateway.js";

/** Long enough that a slow webhook is not treated as lost; short enough to beat a support call. */
const GRACE_SECONDS = 90;
/** How long an unpaid order keeps being polled for a late capture before it is written off. */
const ABANDON_AFTER_HOURS = 2;
const BATCH = 100;

/**
 * The safety net beneath every other payment mechanism.
 *
 * The browser callback and the webhook are both PUSH and both can be lost. This is PULL against the
 * only authoritative source: for every order still marked CREATED past the grace period, ask the
 * gateway what actually happened. A capture goes through confirmBooking, which handles every case
 * (confirm, replay, duplicate, late capture against a failed booking -> refund). Push for latency,
 * pull for the guarantee: the system converges on the truth instead of usually arriving at it.
 */
export async function reconcilePayments(): Promise<{ checked: number; confirmed: number; failed: number; abandoned: number }> {
  const cutoff = new Date(Date.now() - GRACE_SECONDS * 1000);
  let checked = 0;
  let confirmed = 0;
  let failed = 0;
  let abandoned = 0;
  for await (const payment of openPayments(cutoff)) {
    checked++;
    try {
      const gateway = await gatewayFor(payment.provider);
      const attempts = await gateway.fetchOrderPayments(payment.gatewayOrderId);
      const captured = attempts.find((p) => p.status === "captured" || p.status === "authorized");
      if (captured) {
        logger.warn({ bookingId: payment.booking.id.toString(), paymentId: captured.id }, "RECONCILER: found a capture no callback or webhook reported");
        try {
          await confirmBooking({ gatewayOrderId: payment.gatewayOrderId, gatewayPaymentId: captured.id, source: "reconciler" });
        } catch (err) {
          // Orphan/mismatch outcomes are committed (with their refund) before the error is raised.
          if (!(err instanceof AppError && err.statusCode < 500)) throw err;
        }
        confirmed++;
        continue;
      }

      const holdLive = payment.booking.hold?.status === "ACTIVE" && payment.booking.hold.expiresAt > new Date();
      if (payment.booking.status === "PENDING_PAYMENT" && !holdLive) {
        // Abandoned checkout: no capture and the hold is gone. Conditional, so a confirmation that
        // commits in between wins.
        const updated = await db.booking.updateMany({ where: { id: payment.booking.id, status: "PENDING_PAYMENT" }, data: { status: "FAILED", failedAt: new Date() } });
        failed += updated.count;
      }
      if (payment.createdAt < new Date(Date.now() - ABANDON_AFTER_HOURS * 3600 * 1000) && payment.booking.status !== "PENDING_PAYMENT") {
        await db.payment.updateMany({ where: { id: payment.id, status: "CREATED" }, data: { status: "FAILED", lastError: "abandoned: no capture" } });
        abandoned++;
      }
    } catch (err) {
      // One bad order must not stop the batch.
      logger.error({ err, paymentId: payment.id.toString() }, "Reconciliation failed for payment");
    }
  }

  // Bookings whose gateway order was never created (the gateway was down at checkout).
  const orderless = await db.booking.updateMany({
    where: { status: "PENDING_PAYMENT", payments: { none: {} }, createdAt: { lt: cutoff }, OR: [{ hold: { is: null } }, { hold: { status: { not: "ACTIVE" } } }, { hold: { expiresAt: { lte: new Date() } } }] },
    data: { status: "FAILED", failedAt: new Date() },
  });
  failed += orderless.count;

  return { checked, confirmed, failed, abandoned };
}

/** Every order still marked CREATED, a page at a time: unpaid ones stay CREATED for hours, so the oldest page alone would hide newer payments. */
async function* openPayments(cutoff: Date) {
  let after = 0n;
  for (;;) {
    const page = await db.payment.findMany({
      where: { id: { gt: after }, status: "CREATED", createdAt: { lt: cutoff } },
      orderBy: { id: "asc" },
      take: BATCH,
      select: { id: true, provider: true, gatewayOrderId: true, createdAt: true, booking: { select: { id: true, status: true, hold: { select: { status: true, expiresAt: true } } } } },
    });
    yield* page;
    if (page.length < BATCH) return;
    after = page[page.length - 1]!.id;
  }
}
