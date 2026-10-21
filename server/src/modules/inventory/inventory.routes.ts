import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { bestAvailableSchema, createHoldSchema, idSchema } from "@ticketforge/shared";
import { config } from "../../config.js";
import { AppError, ConflictError } from "../../errors.js";
import { currentUser, requireAuth, requireVerifiedEmail } from "../../http/auth.js";
import { idempotency } from "../../http/idempotency.js";
import { rateLimit } from "../../http/rate-limit.js";
import { holdAttempts } from "../../infra/metrics.js";
import { fastReject } from "./fast-reject.js";
import { acquireBestAvailable, acquireHold, getHold, holdResultToView, releaseHold } from "./hold.service.js";

const idParams = z.object({ id: idSchema });

function countOutcome(err: unknown) {
  holdAttempts.inc({ outcome: err instanceof AppError && err.statusCode < 500 ? "conflict" : "error" });
}

export async function inventoryRoutes(app: FastifyInstance) {
  /**
   * Middleware order is cheapest-first and load-bearing: authenticate (rate limiting by user needs a
   * user), then the rate limit (rejects abusers before we spend a database write), then the
   * idempotency claim (a write, so only for requests that will actually be processed). The fast-reject
   * bitmap runs inside the handler, before any database connection is taken.
   */
  const guards = [
    requireAuth,
    requireVerifiedEmail,
    rateLimit({ key: "hold", limit: config.inventory.holdsPerMinute, windowSec: 60, by: "user" }),
    idempotency,
  ];

  app.post("/holds", { preHandler: guards }, async (request, reply) => {
    const body = createHoldSchema.parse(request.body);
    const scheduleId = BigInt(body.scheduleId);
    const seatIds = body.seatIds.map(BigInt);

    const taken = await fastReject(scheduleId, seatIds);
    if (taken) {
      holdAttempts.inc({ outcome: "fast_reject" });
      throw new ConflictError("Some of those seats were just taken", { unavailableSeatIds: taken }, "SEATS_UNAVAILABLE");
    }
    try {
      const result = await acquireHold({ scheduleId, seatIds, userId: currentUser(request).id });
      holdAttempts.inc({ outcome: "success" });
      return reply.status(201).send(holdResultToView(result));
    } catch (err) {
      countOutcome(err);
      throw err;
    }
  });

  app.post("/holds/best-available", { preHandler: guards }, async (request, reply) => {
    const body = bestAvailableSchema.parse(request.body);
    try {
      const result = await acquireBestAvailable({
        scheduleId: BigInt(body.scheduleId),
        quantity: body.quantity,
        ticketTypeId: body.ticketTypeId ? BigInt(body.ticketTypeId) : undefined,
        userId: currentUser(request).id,
      });
      holdAttempts.inc({ outcome: "success" });
      return reply.status(201).send(holdResultToView(result));
    } catch (err) {
      countOutcome(err);
      throw err;
    }
  });

  app.get("/holds/:id", { preHandler: [requireAuth] }, async (request) => {
    const { id } = idParams.parse(request.params);
    return getHold(BigInt(id), currentUser(request).id);
  });

  app.delete("/holds/:id", { preHandler: [requireAuth] }, async (request, reply) => {
    const { id } = idParams.parse(request.params);
    await releaseHold({ holdId: BigInt(id), userId: currentUser(request).id });
    return reply.status(204).send();
  });
}
