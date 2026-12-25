import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { BadRequestError, ConflictError, UnauthorizedError } from "../errors.js";
import { db } from "../infra/db.js";
import { logger } from "../infra/logger.js";

declare module "fastify" {
  interface FastifyRequest {
    idempotencyKeyId?: bigint;
  }
}

const TTL_HOURS = 24;
/**
 * How long a claim may stay IN_PROGRESS. Longer than any request can legitimately run (the hold
 * transaction times out at 10 s, booking creation adds one gateway call), so a key still
 * IN_PROGRESS after this belongs to a process that died; it is taken over instead of returning
 * 409 for a whole day.
 */
const LEASE_SECONDS = 60;

function hashBody(body: unknown): string {
  return createHash("sha256").update(JSON.stringify(body ?? {})).digest("hex");
}

/**
 * Idempotency-Key middleware for endpoints that create things or move money.
 *
 *   absent       -> claim (INSERT ... ON CONFLICT DO NOTHING; the unique constraint arbitrates
 *                   concurrent claims, so there is no check-then-act window), then proceed
 *   IN_PROGRESS  -> a duplicate is in flight: 409 + Retry-After rather than holding a connection
 *   stale lease  -> the owner crashed: take over with a conditional UPDATE, then proceed
 *   COMPLETED    -> replay the stored response verbatim (Idempotent-Replay: true)
 *
 * The same key with a different body is a client bug or an attack: refuse, never replay the old
 * response for a different request (that would report success for something never done).
 */
export async function idempotency(request: FastifyRequest, reply: FastifyReply) {
  const key = request.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[A-Za-z0-9_:.-]{16,120}$/.test(key)) {
    throw new BadRequestError("Idempotency-Key header required (16-120 characters, e.g. a UUID)");
  }
  if (!request.user) throw new UnauthorizedError();
  const userId = request.user.id;
  const requestHash = hashBody(request.body);
  const endpoint = `${request.method} ${request.routeOptions.url}`;

  const claimed = await db.$queryRaw<Array<{ id: bigint }>>`
    INSERT INTO idempotency_key (user_id, key, endpoint, request_hash, state, locked_until, expires_at)
    VALUES (${userId}, ${key}, ${endpoint}, ${requestHash}, 'IN_PROGRESS',
            now() + make_interval(secs => ${LEASE_SECONDS}), now() + make_interval(hours => ${TTL_HOURS}))
    ON CONFLICT (user_id, key) DO NOTHING
    RETURNING id`;
  if (claimed[0]) {
    request.idempotencyKeyId = claimed[0].id;
    return;
  }

  const existing = await db.idempotencyKey.findUnique({ where: { userId_key: { userId, key } } });
  if (!existing) throw new ConflictError("Please retry", undefined, "CONFLICT_RETRY"); // raced with cleanup
  if (existing.endpoint !== endpoint || existing.requestHash !== requestHash) {
    throw new ConflictError("This Idempotency-Key was already used for a different request", undefined, "IDEMPOTENCY_KEY_REUSED");
  }

  if (existing.state === "COMPLETED") {
    logger.debug({ endpoint }, "Replaying idempotent response");
    return reply
      .status(existing.responseCode ?? 200)
      .header("Idempotent-Replay", "true")
      .type("application/json; charset=utf-8")
      .send(JSON.stringify(existing.responseBody ?? null));
  }

  const takenOver = await db.$queryRaw<Array<{ id: bigint }>>`
    UPDATE idempotency_key
       SET locked_until = now() + make_interval(secs => ${LEASE_SECONDS})
     WHERE id = ${existing.id} AND state = 'IN_PROGRESS' AND locked_until <= now()
    RETURNING id`;
  if (takenOver[0]) {
    logger.warn({ endpoint }, "Took over an abandoned idempotency key");
    request.idempotencyKeyId = takenOver[0].id;
    return;
  }

  reply.header("Retry-After", "2");
  throw new ConflictError("A request with this Idempotency-Key is already in progress", undefined, "IDEMPOTENCY_IN_PROGRESS");
}

const RETRYABLE_CODES = new Set(["BUSY", "CONFLICT_RETRY"]);

/**
 * Persist the outcome. A 5xx releases the key instead: the outcome is unknown, and replaying a
 * stored 500 forever would mean the client can never succeed. So does a 409 that asks the client to
 * try again. Any other 4xx is stored, because a 409 for a taken seat will be a 409 again and
 * replaying it is honest.
 */
export function registerIdempotencyHook(app: FastifyInstance) {
  app.addHook("onSend", async (request, reply, payload) => {
    const id = request.idempotencyKeyId;
    if (id === undefined) return payload;
    request.idempotencyKeyId = undefined;
    try {
      const body = typeof payload === "string" && payload.length > 0 ? JSON.parse(payload) : null;
      if (reply.statusCode >= 500 || RETRYABLE_CODES.has(body?.error?.code)) {
        await db.idempotencyKey.delete({ where: { id } });
      } else {
        await db.idempotencyKey.update({
          where: { id },
          data: { state: "COMPLETED", responseCode: reply.statusCode, responseBody: body },
        });
      }
    } catch (err) {
      logger.warn({ err }, "Failed to persist idempotent response");
    }
    return payload;
  });
}
