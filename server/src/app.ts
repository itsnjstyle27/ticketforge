import { randomUUID } from "node:crypto";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import Fastify, { type FastifyBaseLogger, type FastifyInstance, LogController } from "fastify";
import { config } from "./config.js";
import { registerErrorHandler } from "./http/error-handler.js";
import { registerIdempotencyHook } from "./http/idempotency.js";
import { registerRawBodyJsonParser } from "./http/raw-body.js";
import { logger } from "./infra/logger.js";
import { httpDuration } from "./infra/metrics.js";
import { adminRoutes } from "./modules/admin/admin.routes.js";
import { authRoutes } from "./modules/auth/auth.routes.js";
import { bookingRoutes } from "./modules/booking/booking.routes.js";
import { catalogRoutes } from "./modules/catalog/catalog.routes.js";
import { healthRoutes } from "./modules/health/health.routes.js";
import { inventoryRoutes } from "./modules/inventory/inventory.routes.js";
import { paymentRoutes } from "./modules/payment/payment.routes.js";
import { webhookRoutes } from "./modules/payment/webhook.routes.js";

/**
 * The modular monolith. One deployable API whose modules talk through services, never through each
 * other's tables, so a module (inventory first) could be extracted later without archaeology.
 */
export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: logger as FastifyBaseLogger,
    // Behind the reverse proxy: trust X-Forwarded-For so rate limits see real client IPs.
    trustProxy: true,
    genReqId: (req) => {
      const incoming = req.headers["x-request-id"];
      return typeof incoming === "string" && /^[A-Za-z0-9-]{8,64}$/.test(incoming) ? incoming : randomUUID();
    },
    requestIdHeader: false,
    bodyLimit: 100 * 1024, // no endpoint needs more
    logController: new LogController({ disableRequestLogging: config.isTest }),
  });

  // The API serves JSON only; the SPA's own CSP is set by the reverse proxy serving it.
  await app.register(helmet, { contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } } });
  await app.register(cors, {
    origin: config.clientOrigin,
    credentials: true, // the refresh cookie
    methods: ["GET", "POST", "DELETE"],
    allowedHeaders: ["Content-Type", "Authorization", "Idempotency-Key", "X-Request-Id"],
    exposedHeaders: ["X-Request-Id", "Idempotent-Replay", "Retry-After"],
  });
  await app.register(cookie);
  registerRawBodyJsonParser(app);
  registerErrorHandler(app);
  registerIdempotencyHook(app);

  app.addHook("onSend", async (request, reply, payload) => {
    reply.header("X-Request-Id", request.id);
    return payload;
  });
  app.addHook("onResponse", async (request, reply) => {
    httpDuration.observe({ method: request.method, route: request.routeOptions.url ?? "unmatched", status: String(reply.statusCode) }, reply.elapsedTime / 1000);
  });

  await app.register(healthRoutes);
  await app.register(
    async (api) => {
      await api.register(authRoutes, { prefix: "/auth" });
      await api.register(catalogRoutes);
      await api.register(inventoryRoutes);
      await api.register(bookingRoutes);
      await api.register(paymentRoutes);
      await api.register(webhookRoutes);
      await api.register(adminRoutes, { prefix: "/admin" });
    },
    { prefix: "/api/v1" },
  );
  return app;
}
