import type { FastifyError, FastifyInstance } from "fastify";
import { config } from "../config.js";
import { AppError, InternalError } from "../errors.js";
import { isDeadlock, isLockTimeout, isSerializationFailure, isUniqueViolation } from "../infra/db.js";
import { deadlocks } from "../infra/metrics.js";

interface ZodLikeError {
  name: string;
  issues: Array<{ path: PropertyKey[]; message: string }>;
}

function isZodError(err: unknown): err is ZodLikeError {
  return typeof err === "object" && err !== null && (err as { name?: string }).name === "ZodError" && Array.isArray((err as ZodLikeError).issues);
}

/**
 * One place that turns errors into HTTP responses. Every response carries the request id: when a
 * user reports "my booking failed at 8:04 pm", it is the only fast path from complaint to log line.
 */
export function registerErrorHandler(app: FastifyInstance) {
  app.setErrorHandler((err: FastifyError | Error, request, reply) => {
    const requestId = request.id;
    const send = (status: number, code: string, message: string, details?: Record<string, unknown>) =>
      reply.status(status).send({ error: { code, message, ...(details ? { details } : {}), requestId } });

    if (err instanceof AppError) {
      request.log[err.isOperational ? "info" : "error"]({ code: err.code, status: err.statusCode, msg: err.message }, "request failed");
      if (err.statusCode === 429 && err.details?.retryAfterSeconds) reply.header("Retry-After", String(err.details.retryAfterSeconds));
      return send(err.statusCode, err.code, err.message, err.details);
    }

    if (isZodError(err)) {
      return send(400, "VALIDATION_ERROR", "Request validation failed", {
        issues: err.issues.map((i) => ({ field: i.path.map(String).join("."), message: i.message })),
      });
    }

    // Database outcomes that map to HTTP semantics.
    if (isDeadlock(err)) {
      // Structurally impossible given the global ORDER BY id rule. If this fires, a lock site was
      // written without it: a real bug, not routine contention, so log it loudly.
      deadlocks.inc();
      request.log.error({ err }, "DEADLOCK detected: a lock path violates the ORDER BY id rule");
      return send(409, "CONFLICT_RETRY", "Please try again");
    }
    if (isSerializationFailure(err)) return send(409, "CONFLICT_RETRY", "Please try again");
    if (isLockTimeout(err)) return send(409, "BUSY", "These seats are in high demand right now. Please try again.");
    if (isUniqueViolation(err)) return send(409, "ALREADY_EXISTS", "That already exists");

    const fastifyError = err as FastifyError;
    if (fastifyError.validation) return send(400, "VALIDATION_ERROR", err.message);
    if (fastifyError.statusCode && fastifyError.statusCode >= 400 && fastifyError.statusCode < 500) {
      return send(fastifyError.statusCode, fastifyError.code ?? "BAD_REQUEST", err.message);
    }

    request.log.error({ err }, "Unhandled error");
    const safe = new InternalError();
    // Never leak internals in production; in development a generic message makes debugging miserable.
    return send(500, safe.code, config.isProd ? safe.message : err.message);
  });

  app.setNotFoundHandler((request, reply) => {
    reply.status(404).send({ error: { code: "NOT_FOUND", message: `Route ${request.method} ${request.url} not found`, requestId: request.id } });
  });
}
