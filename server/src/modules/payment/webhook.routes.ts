import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { config } from "../../config.js";
import { AppError } from "../../errors.js";
import { db } from "../../infra/db.js";
import { logger } from "../../infra/logger.js";
import { confirmBooking } from "../booking/confirm.service.js";
import { gatewayFor } from "./gateway.js";
import { recordPaymentFailure } from "./payment.service.js";
import { markRefundFailed, markRefundProcessed } from "./refund.service.js";

const webhookSchema = z.object({
  event: z.string(),
  payload: z.object({
    payment: z.object({ entity: z.object({ id: z.string(), order_id: z.string(), error_description: z.string().nullish() }) }).optional(),
    refund: z.object({ entity: z.object({ id: z.string(), payment_id: z.string(), status: z.string().optional() }) }).optional(),
  }),
});

/**
 * Gateway webhooks: the reliable half of the dual confirmation path.
 *
 * The three hazards, and the answers:
 *   duplicates     -> the provider's event id is recorded in webhook_event (unique), and every handler
 *                     is idempotent anyway (the browser callback and the webhook are two different
 *                     messages about one payment, so event-id dedup alone could not catch that pair);
 *   out of order   -> handlers re-read current state under locks and consult the state machine instead
 *                     of assuming the event is the latest truth (a stale capture cannot un-refund);
 *   retry semantics-> 200 for processed, duplicate, definitive business outcomes and unhandled types;
 *                     5xx ONLY for transient failures we want redelivered. A 500 for an unknown event
 *                     type would be retried forever and eventually get the endpoint disabled.
 *
 * The event id is recorded only AFTER successful processing: recording it first would turn a failed
 * attempt into a "duplicate" on the gateway's retry, and the booking would never be confirmed.
 */
async function handleWebhook(provider: "MOCK" | "RAZORPAY", request: FastifyRequest, reply: FastifyReply) {
  const gateway = await gatewayFor(provider);
  const signature = request.headers["x-razorpay-signature"];
  if (!request.rawBody || typeof signature !== "string" || !gateway.verifyWebhookSignature(request.rawBody, signature)) {
    logger.error({ ip: request.ip, provider }, "SECURITY: invalid webhook signature");
    // 400, not 401/5xx: a forged request should not be retried.
    return reply.status(400).send({ error: "invalid signature" });
  }

  const eventIdHeader = request.headers["x-razorpay-event-id"];
  const eventId = typeof eventIdHeader === "string" && eventIdHeader.length <= 160 ? eventIdHeader : null;
  const providerKey = provider.toLowerCase();
  if (eventId) {
    const seen = await db.webhookEvent.findUnique({ where: { provider_eventId: { provider: providerKey, eventId } }, select: { id: true } });
    if (seen) {
      logger.info({ eventId }, "Duplicate webhook acknowledged without reprocessing");
      return reply.status(200).send({ status: "duplicate" });
    }
  }

  const parsed = webhookSchema.safeParse(request.body);
  if (!parsed.success) return reply.status(200).send({ status: "ignored" });
  const { event, payload } = parsed.data;

  try {
    switch (event) {
      case "payment.captured":
      case "payment.authorized":
      case "order.paid":
        if (payload.payment) await confirmBooking({ gatewayOrderId: payload.payment.entity.order_id, gatewayPaymentId: payload.payment.entity.id, source: "webhook" });
        break;
      case "payment.failed":
        if (payload.payment) {
          await recordPaymentFailure({
            gatewayOrderId: payload.payment.entity.order_id,
            gatewayPaymentId: payload.payment.entity.id,
            reason: payload.payment.entity.error_description ?? "declined",
          });
        }
        break;
      case "refund.processed":
        if (payload.refund) {
          const refund = await db.refund.findUnique({ where: { gatewayRefundId: payload.refund.entity.id }, select: { id: true } });
          if (refund) await markRefundProcessed(refund.id);
        }
        break;
      case "refund.failed":
        if (payload.refund) await markRefundFailed(payload.refund.entity.id, payload.refund.entity.status ?? "failed");
        break;
      default:
        logger.debug({ event }, "Unhandled webhook event type");
    }
  } catch (err) {
    if (err instanceof AppError && err.statusCode < 500) {
      // A definitive business outcome (orphan refunded, unknown order, ...): retrying will not change it.
      logger.warn({ event, code: err.code, msg: err.message }, "Webhook processed with a business outcome");
    } else {
      logger.error({ err, event }, "Webhook processing failed; asking the gateway to retry");
      return reply.status(500).send({ error: "processing failed" });
    }
  }

  if (eventId) {
    await db.$executeRaw`
      INSERT INTO webhook_event (provider, event_id, event_type) VALUES (${providerKey}, ${eventId}, ${event})
      ON CONFLICT (provider, event_id) DO NOTHING`;
  }
  return reply.status(200).send({ status: "ok" });
}

export async function webhookRoutes(app: FastifyInstance) {
  app.post("/webhooks/razorpay", async (request, reply) => handleWebhook("RAZORPAY", request, reply));
  if (config.payments.provider === "mock") {
    app.post("/webhooks/mock", async (request, reply) => handleWebhook("MOCK", request, reply));
  }
}
