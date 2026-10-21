import type { FastifyReply, FastifyRequest } from "fastify";
import { TooManyRequestsError } from "../errors.js";
import { kv } from "../infra/kv.js";
import { logger } from "../infra/logger.js";
import { holdAttempts } from "../infra/metrics.js";

interface RateLimitOptions {
  key: string;
  limit: number;
  windowSec: number;
  /** User-scoped limits avoid a campus NAT throttling everyone behind one IP. */
  by?: "ip" | "user";
}

/**
 * Sliding-window limiter on the key-value store.
 *
 * FAILS OPEN: if the store is unreachable, the request proceeds. A cache outage should not become a
 * login outage; the residual brute-force window is bounded by Argon2's cost per attempt and is
 * visible in the warning log. (For an endpoint that moved money directly, failing closed would be
 * defensible; the trade-off depends on the asymmetry of the downside.)
 */
export function rateLimit(options: RateLimitOptions) {
  const { key, limit, windowSec, by = "ip" } = options;
  return async function rateLimitGuard(request: FastifyRequest, reply: FastifyReply) {
    const identity = by === "user" && request.user ? `u:${request.user.id}` : `ip:${request.ip}`;
    let result: { allowed: boolean; retryAfterSeconds: number };
    try {
      result = await kv().slidingWindow(`rl:${key}:${identity}`, limit, windowSec * 1000);
    } catch (err) {
      logger.warn({ err: (err as Error).message, key }, "Rate limiter unavailable; failing open");
      return;
    }
    reply.header("X-RateLimit-Limit", limit);
    if (!result.allowed) {
      if (key === "hold") holdAttempts.inc({ outcome: "rate_limited" });
      throw new TooManyRequestsError(Math.max(result.retryAfterSeconds, 1));
    }
  };
}
