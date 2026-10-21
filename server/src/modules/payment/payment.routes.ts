import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { type MockPaymentResult, type PaymentVerifyResponse, mockPaySchema, verifyPaymentSchema } from "@ticketforge/shared";
import { config } from "../../config.js";
import { NotFoundError, UnauthorizedError } from "../../errors.js";
import { currentUser, requireAuth } from "../../http/auth.js";
import { rateLimit } from "../../http/rate-limit.js";
import { logger } from "../../infra/logger.js";
import { confirmBooking } from "../booking/confirm.service.js";
import { gatewayFor } from "./gateway.js";
import type { MockGateway } from "./mock.gateway.js";
import { findOwnedPayment, recordPaymentFailure } from "./payment.service.js";

export async function paymentRoutes(app: FastifyInstance) {
  /**
   * The client callback path: fast, but unreliable (the browser may close, the train may enter a
   * tunnel). The webhook is the reliable path; both converge on the same idempotent confirmBooking.
   * Note the schema has no amount field: there is nothing to tamper with.
   */
  app.post(
    "/payments/verify",
    { preHandler: [requireAuth, rateLimit({ key: "verify", limit: 20, windowSec: 60, by: "user" })] },
    async (request): Promise<PaymentVerifyResponse> => {
      const body = verifyPaymentSchema.parse(request.body);
      const user = currentUser(request);
      const payment = await findOwnedPayment(body.razorpay_order_id, user.id);
      if (!payment) throw new NotFoundError("Payment");
      const gateway = await gatewayFor(payment.provider);
      if (!gateway.verifyCheckoutSignature(body.razorpay_order_id, body.razorpay_payment_id, body.razorpay_signature)) {
        // Not a user mistake: an attack or a serious bug. Visible in alerting.
        logger.error({ userId: user.id.toString(), orderId: body.razorpay_order_id }, "SECURITY: invalid checkout signature");
        throw new UnauthorizedError("Payment signature verification failed");
      }
      const result = await confirmBooking({ gatewayOrderId: body.razorpay_order_id, gatewayPaymentId: body.razorpay_payment_id, source: "client" });
      return { bookingId: result.bookingId.toString(), reference: result.reference, status: result.status };
    },
  );

  if (config.payments.provider !== "mock") return;

  /**
   * The mock checkout sheet. Stands in for the customer completing (or failing) payment inside the
   * gateway's UI, then — like the real gateway — delivers a signed webhook after a delay. Set
   * MOCK_WEBHOOK_DELAY_MS=-1 to drop the webhook and watch the reconciler recover the booking.
   */
  app.post(
    "/mock-gateway/orders/:orderId/pay",
    { preHandler: [requireAuth, rateLimit({ key: "mock-pay", limit: 30, windowSec: 60, by: "user" })] },
    async (request): Promise<MockPaymentResult> => {
      const { orderId } = z.object({ orderId: z.string().min(4).max(60) }).parse(request.params);
      const { outcome } = mockPaySchema.parse(request.body);
      const payment = await findOwnedPayment(orderId, currentUser(request).id);
      if (!payment || payment.provider !== "MOCK") throw new NotFoundError("Payment session");

      const gateway = (await gatewayFor("MOCK")) as MockGateway;
      const { payment: gp, signature } = await gateway.simulatePayment(orderId, outcome);
      if (outcome === "failure") await recordPaymentFailure({ gatewayOrderId: orderId, gatewayPaymentId: gp.id, reason: gp.errorDescription ?? "declined" });

      const delay = config.payments.mockWebhookDelayMs;
      if (delay >= 0) {
        const webhook = gateway.buildWebhook(gp);
        setTimeout(() => {
          fetch(`${config.apiBaseUrl}/api/v1/webhooks/mock`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Razorpay-Signature": webhook.signature, "X-Razorpay-Event-Id": webhook.eventId },
            body: webhook.body,
          }).catch((err: Error) => logger.warn({ err: err.message }, "Mock webhook delivery failed (the reconciler will recover)"));
        }, delay).unref();
      }

      return {
        outcome,
        razorpay_order_id: orderId,
        razorpay_payment_id: gp.id,
        razorpay_signature: signature,
        errorDescription: gp.errorDescription,
      };
    },
  );
}
