import "./process-name.js";
import { eventBus } from "../infra/bus.js";
import { db } from "../infra/db.js";
import { kv } from "../infra/kv.js";
import { logger } from "../infra/logger.js";
import { PgListener } from "../infra/pg-listener.js";
import { auditSoldCounters, cleanupIdempotencyKeys, pruneDeliveredEvents, writeHeartbeat } from "./jobs/maintenance.js";
import { dispatchOutbox } from "./jobs/outbox-dispatcher.js";
import { reconcilePayments } from "./jobs/reconciler.js";
import { sweepExpiredHolds } from "./jobs/hold-sweeper.js";
import { JobRunner } from "./runner.js";

/**
 * The worker: a separate process sharing the API's codebase. Node runs JavaScript on one thread, so a
 * sweep over thousands of rows inside the API would block its event loop and add latency to every
 * request at exactly the moment load is highest. Separate process, separate event loop.
 *
 * Run exactly one in production. Everything uses SKIP LOCKED, so two would be safe, only redundant.
 */
async function main() {
  const runner = new JobRunner();
  runner.every("outbox", 1_000, dispatchOutbox); // also woken instantly by NOTIFY
  runner.every("hold-sweeper", 5_000, sweepExpiredHolds);
  runner.every("reconciler", 60_000, reconcilePayments);
  runner.every("idempotency-cleanup", 3_600_000, cleanupIdempotencyKeys);
  runner.every("prune-events", 3_600_000, pruneDeliveredEvents);
  runner.every("counter-audit", 300_000, auditSoldCounters);
  runner.every("heartbeat", 10_000, () => writeHeartbeat({ pid: process.pid, jobs: runner.status() }));

  // Transactional wake-up: the outbox trigger NOTIFYs on commit, so seat changes reach browsers in
  // milliseconds instead of on the next poll. Polling stays as the safety net (NOTIFY is not a queue).
  const listener = new PgListener("outbox-wakeup");
  listener.on("tf_outbox", () => runner.trigger("outbox"));
  listener.onReconnect(() => runner.trigger("outbox"));
  await listener.start();

  runner.start();
  logger.info({ bus: eventBus().backend, cache: kv().backend }, "Worker started");

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, "Worker shutting down");
    await runner.stop(); // let the current job finish rather than abandon a transaction
    await Promise.allSettled([listener.stop(), eventBus().close(), kv().close(), db.$disconnect()]);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err: unknown) => {
  logger.fatal({ err }, "Worker failed to start");
  process.exit(1);
});
