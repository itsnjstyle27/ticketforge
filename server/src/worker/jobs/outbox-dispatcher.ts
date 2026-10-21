import { db } from "../../infra/db.js";
import { logger } from "../../infra/logger.js";
import { handleOutboxEvent } from "../handlers.js";

const BATCH = 100;
const LEASE_SECONDS = 30;
/** After this many failed deliveries an event needs a human: it is dead-lettered and surfaced in Ops. */
export const MAX_ATTEMPTS = 10;

type ClaimedEvent = { id: bigint; event_type: string; payload: Record<string, unknown>; attempts: number };

/**
 * Drain the transactional outbox.
 *
 * Claiming is a short UPDATE ... WHERE id IN (SELECT ... FOR UPDATE SKIP LOCKED) RETURNING that sets a
 * lease. The handlers then run OUTSIDE any transaction: a refund is an HTTP call to the gateway, and
 * holding a row lock across someone else's latency is exactly what this design avoids everywhere else.
 * If the worker dies mid-batch the lease lapses and the events are picked up again (at-least-once).
 *
 * Failures back off exponentially (2^attempts seconds, capped at 5 minutes) and dead-letter after
 * MAX_ATTEMPTS instead of retrying silently forever.
 */
export async function dispatchOutbox(): Promise<{ processed: number; failed: number; deadLettered: number }> {
  let processed = 0;
  let failed = 0;
  let deadLettered = 0;
  for (;;) {
    const events = await db.$queryRaw<ClaimedEvent[]>`
      UPDATE outbox_event
         SET locked_until = now() + make_interval(secs => ${LEASE_SECONDS}), attempts = attempts + 1
       WHERE id IN (
         SELECT id FROM outbox_event
          WHERE processed_at IS NULL AND dead_lettered_at IS NULL
            AND available_at <= now()
            AND (locked_until IS NULL OR locked_until < now())
          ORDER BY id
          LIMIT ${BATCH}
            FOR UPDATE SKIP LOCKED)
      RETURNING id, event_type, payload, attempts`;
    if (events.length === 0) break;
    // RETURNING order is unspecified; deliver in commit-safe id order (per-seat events are ordered by
    // id because row locks serialise the transactions that wrote them).
    events.sort((a, b) => (a.id < b.id ? -1 : 1));

    for (const event of events) {
      try {
        await handleOutboxEvent(event.event_type, event.payload);
        await db.$executeRaw`UPDATE outbox_event SET processed_at = now(), locked_until = NULL, last_error = NULL WHERE id = ${event.id}`;
        processed++;
      } catch (err) {
        failed++;
        const message = (err instanceof Error ? err.message : String(err)).slice(0, 1000);
        if (event.attempts >= MAX_ATTEMPTS) {
          deadLettered++;
          logger.error({ eventId: event.id.toString(), eventType: event.event_type, attempts: event.attempts, err: message }, "DEAD LETTER: outbox event needs manual attention");
          await db.$executeRaw`
            UPDATE outbox_event SET dead_lettered_at = now(), locked_until = NULL, last_error = ${message} WHERE id = ${event.id}`;
        } else {
          logger.warn({ eventId: event.id.toString(), eventType: event.event_type, attempts: event.attempts, err: message }, "Outbox delivery failed; will retry");
          await db.$executeRaw`
            UPDATE outbox_event
               SET available_at = now() + make_interval(secs => LEAST(power(2, ${event.attempts})::int, 300)),
                   locked_until = NULL, last_error = ${message}
             WHERE id = ${event.id}`;
        }
      }
    }
    if (events.length < BATCH) break;
  }
  return { processed, failed, deadLettered };
}
