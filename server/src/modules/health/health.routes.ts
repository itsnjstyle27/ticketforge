import type { FastifyInstance } from "fastify";
import { db } from "../../infra/db.js";
import { kv } from "../../infra/kv.js";
import { holdConversion, registry } from "../../infra/metrics.js";

/**
 * Liveness answers "should you restart me?" and must NOT check dependencies: restarting a healthy
 * process does not fix someone else's database, and doing it to every replica at once turns a blip
 * into an outage. Readiness answers "should you send me traffic?" and does check them.
 *
 * Redis down is "degraded", still 200: the system is correct without it (PostgreSQL is the source of
 * truth), so the instance stays in rotation.
 */
export async function healthRoutes(app: FastifyInstance) {
  app.get("/health/live", async () => ({ status: "ok" }));

  app.get("/health/ready", async (_request, reply) => {
    const checks: Record<string, "ok" | "fail" | "degraded"> = {};
    let healthy = true;
    try {
      await db.$queryRaw`SELECT 1`;
      checks.database = "ok";
    } catch {
      checks.database = "fail";
      healthy = false;
    }
    checks.cache = (await kv().ping()) ? "ok" : "degraded";
    return reply.status(healthy ? 200 : 503).send({ status: healthy ? "ok" : "fail", checks, cacheBackend: kv().backend });
  });

  // Not routed by the reverse proxy: scraped privately by Prometheus.
  app.get("/metrics", async (_request, reply) => {
    try {
      const [row] = await db.$queryRaw<Array<{ total: bigint; converted: bigint }>>`
        SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE status = 'CONVERTED') AS converted
          FROM seat_hold WHERE created_at > now() - interval '15 minutes'`;
      const total = Number(row?.total ?? 0);
      if (total > 0) holdConversion.set(Number(row?.converted ?? 0) / total);
    } catch {
      // A metrics scrape must never fail because one gauge could not be computed.
    }
    reply.header("Content-Type", registry.contentType);
    return registry.metrics();
  });
}
