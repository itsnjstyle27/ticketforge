import type { Prisma } from "../../infra/db.js";
import { db } from "../../infra/db.js";
import { logger } from "../../infra/logger.js";

/** Expired idempotency keys, in bounded batches so a backlog never locks the table for long. */
export async function cleanupIdempotencyKeys(): Promise<{ deleted: number }> {
  let deleted = 0;
  for (;;) {
    const n = await db.$executeRaw`
      DELETE FROM idempotency_key WHERE id IN (SELECT id FROM idempotency_key WHERE expires_at < now() LIMIT 5000)`;
    deleted += n;
    if (n < 5000) break;
  }
  return { deleted };
}

/** Table hygiene: delivered outbox rows and old webhook ids. Dead letters are kept for humans. */
export async function pruneDeliveredEvents(): Promise<{ outbox: number; webhooks: number }> {
  const outbox = await db.$executeRaw`
    DELETE FROM outbox_event WHERE id IN (
      SELECT id FROM outbox_event WHERE processed_at < now() - interval '7 days' LIMIT 10000)`;
  const webhooks = await db.$executeRaw`
    DELETE FROM webhook_event WHERE id IN (
      SELECT id FROM webhook_event WHERE received_at < now() - interval '30 days' LIMIT 10000)`;
  return { outbox, webhooks };
}

/**
 * event_schedule.sold_seats is denormalised (incremented by confirmation, decremented by
 * cancellation, both atomically). Any future path that changes seat status without going through
 * those two would make it drift silently. This compares it with the truth and makes drift loud.
 */
export async function auditSoldCounters(): Promise<{ drifted: number }> {
  const drift = await db.$queryRaw<Array<{ id: bigint; sold_seats: number; actual: bigint }>>`
    SELECT es.id, es.sold_seats, COUNT(si.id) FILTER (WHERE si.status = 'SOLD') AS actual
      FROM event_schedule es
      LEFT JOIN seat_inventory si ON si.schedule_id = es.id
     WHERE es.status = 'ON_SALE'
     GROUP BY es.id
    HAVING es.sold_seats <> COUNT(si.id) FILTER (WHERE si.status = 'SOLD')`;
  for (const d of drift) {
    logger.error({ scheduleId: d.id.toString(), counter: d.sold_seats, actual: Number(d.actual) }, "COUNTER DRIFT: sold_seats disagrees with seat_inventory");
  }
  return { drifted: drift.length };
}

export async function writeHeartbeat(info: Record<string, unknown>): Promise<void> {
  const value = info as Prisma.InputJsonValue;
  await db.workerHeartbeat.upsert({
    where: { name: "worker" },
    create: { name: "worker", beatAt: new Date(), info: value },
    update: { beatAt: new Date(), info: value },
  });
}
