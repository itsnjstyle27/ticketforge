import { afterAll, beforeEach } from "vitest";
import { db } from "../../src/infra/db.js";
import { createMemoryStore, setKeyValueStoreForTests } from "../../src/infra/kv.js";
import { clearLayoutCacheForTests } from "../../src/modules/catalog/seatmap.service.js";

beforeEach(async () => {
  // TRUNCATE ... RESTART IDENTITY CASCADE: far faster than DELETE, and ids restart so tests are
  // predictable. (Row triggers, including the audit log's append-only guard, do not fire on TRUNCATE.)
  await db.$executeRaw`
    TRUNCATE TABLE
      ticket, refund, payment, booking_item, booking, seat_inventory, seat_hold, ticket_type,
      event_schedule, seat, section, venue, event, refresh_token, "user", outbox_event,
      idempotency_key, webhook_event, audit_log, worker_heartbeat,
      mock_gateway_refund, mock_gateway_payment, mock_gateway_order
    RESTART IDENTITY CASCADE`;
  setKeyValueStoreForTests(createMemoryStore());
  clearLayoutCacheForTests();
});

afterAll(async () => {
  await db.$disconnect();
});
