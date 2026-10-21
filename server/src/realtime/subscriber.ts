import { eventBus } from "../infra/bus.js";
import { logger } from "../infra/logger.js";
import { invalidateStatus } from "../modules/catalog/seatmap.service.js";
import { applyToBitmap } from "../modules/inventory/fast-reject.js";
import { queueSeatUpdates, requestResyncAll } from "./broadcaster.js";

/**
 * Bus -> this node. Every consumer here is idempotent (setting a seat to a state twice is harmless),
 * which is what at-least-once delivery from the outbox requires.
 */
export async function startRealtimeSubscriber(): Promise<void> {
  await eventBus().subscribe(
    (event) => {
      const scheduleId = BigInt(event.scheduleId);
      void invalidateStatus(scheduleId);
      if (event.kind === "seats") {
        void applyToBitmap(scheduleId, event.updates);
        queueSeatUpdates(event.scheduleId, event.updates);
      }
    },
    () => {
      logger.warn("Event bus reconnected; asking clients to re-sync");
      requestResyncAll();
    },
  );
  logger.info({ backend: eventBus().backend }, "Realtime subscriber started");
}
