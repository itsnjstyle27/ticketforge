import type { AddressInfo } from "node:net";
import { type SeatsUpdateMessage, WS_EVENTS } from "@ticketforge/shared";
import type { FastifyInstance } from "fastify";
import { io as connect } from "socket.io-client";
import { afterEach, describe, expect, it } from "vitest";
import { eventBus } from "../../src/infra/bus.js";
import { type KeyValueStore, setKeyValueStoreForTests } from "../../src/infra/kv.js";
import { attachRealtime, closeRealtime } from "../../src/realtime/socket.js";
import { startRealtimeSubscriber } from "../../src/realtime/subscriber.js";
import { bearer, createUser, drainOutbox, idemKey, seedSchedule, testApp } from "../factories.js";

/** A cache that is down: every call fails, as ioredis does with the offline queue disabled. */
const deadCache: KeyValueStore = new Proxy({ backend: "redis" } as KeyValueStore, {
  get(target, property) {
    if (property === "backend") return target.backend;
    if (property === "ping") return async () => false;
    return async () => {
      throw new Error("ECONNREFUSED (simulated Redis outage)");
    };
  },
});

describe("resilience", () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await closeRealtime();
    await app?.close();
    app = undefined;
  });

  it("keeps selling seats correctly when Redis is completely down", async () => {
    // The governing rule: PostgreSQL is the source of truth, Redis an accelerator. Kill Redis and
    // the system must stay correct, only slower. Tested, not asserted.
    app = await testApp();
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    const [buyer, rival] = [await createUser(), await createUser()];
    setKeyValueStoreForTests(deadCache);

    const ready = await app.inject({ method: "GET", url: "/health/ready" });
    expect(ready.statusCode).toBe(200); // degraded, still in rotation
    expect(ready.json().checks.cache).toBe("degraded");

    const map = await app.inject({ method: "GET", url: `/api/v1/schedules/${scheduleId}/seatmap` });
    expect(map.statusCode).toBe(200);

    const hold = async (user: typeof buyer) =>
      app!.inject({
        method: "POST",
        url: "/api/v1/holds",
        headers: { ...(await bearer(user)), "idempotency-key": idemKey() },
        payload: { scheduleId: scheduleId.toString(), seatIds: [seatIds[0]!.toString()] },
      });
    expect((await hold(buyer)).statusCode).toBe(201); // rate limiter and fast-reject fail open
    expect((await hold(rival)).statusCode).toBe(409); // the database still refuses the double hold

    const status = await app.inject({ method: "GET", url: `/api/v1/schedules/${scheduleId}/seatmap/status` });
    expect(status.json().status[0]).toBe("H");
  });

  it("pushes seat changes to subscribed browsers over WebSocket", async () => {
    app = await testApp();
    attachRealtime(app.server);
    await startRealtimeSubscriber();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as AddressInfo;
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    const user = await createUser();

    const socket = connect(`http://127.0.0.1:${port}`, { transports: ["websocket"], auth: { token: (await bearer(user)).authorization.slice(7) } });
    const messages: SeatsUpdateMessage[] = [];
    socket.on(WS_EVENTS.seats, (m: SeatsUpdateMessage) => messages.push(m));
    await new Promise<void>((resolve, reject) => {
      socket.on("connect", () => resolve());
      socket.on("connect_error", reject);
    });
    socket.emit(WS_EVENTS.subscribe, scheduleId.toString());
    await new Promise((r) => setTimeout(r, 100));

    const res = await app.inject({
      method: "POST",
      url: "/api/v1/holds",
      headers: { ...(await bearer(user)), "idempotency-key": idemKey() },
      payload: { scheduleId: scheduleId.toString(), seatIds: [seatIds[2]!.toString(), seatIds[3]!.toString()] },
    });
    expect(res.statusCode).toBe(201);
    await drainOutbox(); // what the worker does the moment the outbox NOTIFY arrives

    await expect.poll(() => messages.length, { timeout: 3000 }).toBeGreaterThan(0);
    const updates = messages.flatMap((m) => m.updates);
    expect(updates).toEqual(
      expect.arrayContaining([
        [seatIds[2]!.toString(), "H", 1],
        [seatIds[3]!.toString(), "H", 1],
      ]),
    );
    expect(messages[0]!.scheduleId).toBe(scheduleId.toString());
    socket.disconnect();
    await eventBus().close();
  });
});
