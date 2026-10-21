import { buildApp } from "./app.js";
import { config } from "./config.js";
import { eventBus } from "./infra/bus.js";
import { db } from "./infra/db.js";
import { kv } from "./infra/kv.js";
import { logger } from "./infra/logger.js";
import { attachRealtime, closeRealtime } from "./realtime/socket.js";
import { startRealtimeSubscriber } from "./realtime/subscriber.js";

async function main() {
  const app = await buildApp();
  attachRealtime(app.server);
  await startRealtimeSubscriber();
  await app.listen({ port: config.port, host: "0.0.0.0" });
  logger.info({ port: config.port, env: config.env, cache: kv().backend, bus: eventBus().backend, concurrency: config.inventory.concurrencyMode }, "API listening");

  // Graceful shutdown, in order. Stop accepting work and let in-flight requests finish FIRST, then
  // close downstream resources. Reversed, open booking transactions are killed mid-flight and a
  // customer who just paid sees a failure.
  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, "Shutting down");
    const force = setTimeout(() => process.exit(1), 15_000);
    force.unref();
    await closeRealtime();
    await app.close();
    await Promise.allSettled([eventBus().close(), kv().close(), db.$disconnect()]);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err: unknown) => {
  logger.fatal({ err }, "Failed to start");
  process.exit(1);
});
