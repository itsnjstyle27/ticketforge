import { setTimeout as delay } from "node:timers/promises";
import type { Redis } from "ioredis";
import type { SeatUpdate } from "@ticketforge/shared";
import { config } from "../config.js";
import { db } from "./db.js";
import { createRedisClient } from "./kv.js";
import { logger } from "./logger.js";
import { PgListener } from "./pg-listener.js";

/**
 * Fan-out bus from the worker (which drains the outbox) to every API node (which own the sockets).
 * Every node receives every event and emits only to its own local sockets, so no Socket.IO adapter
 * is needed and nothing is delivered twice.
 *
 * Redis pub/sub when REDIS_URL is set; otherwise PostgreSQL LISTEN/NOTIFY, which needs no extra
 * infrastructure. Delivery is at-most-once either way: consumers recover from gaps by re-syncing.
 */
export type BusEvent =
  | { kind: "seats"; scheduleId: string; updates: SeatUpdate[] }
  | { kind: "schedule-changed"; scheduleId: string };

export interface EventBus {
  readonly backend: "redis" | "postgres";
  publish(event: BusEvent): Promise<void>;
  subscribe(handler: (event: BusEvent) => void, onReconnect: () => void): Promise<void>;
  close(): Promise<void>;
}

const CHANNEL = "tf_events";
// NOTIFY payloads are capped at 8000 bytes; a sweep can release hundreds of seats at once.
const MAX_UPDATES_PER_MESSAGE = 150;
/** How long startup waits for the first Redis subscription before carrying on without it. */
const SUBSCRIBE_WAIT_MS = 3_000;

function chunk(event: BusEvent): BusEvent[] {
  if (event.kind !== "seats" || event.updates.length <= MAX_UPDATES_PER_MESSAGE) return [event];
  const out: BusEvent[] = [];
  for (let i = 0; i < event.updates.length; i += MAX_UPDATES_PER_MESSAGE) {
    out.push({ ...event, updates: event.updates.slice(i, i + MAX_UPDATES_PER_MESSAGE) });
  }
  return out;
}

function parse(raw: string): BusEvent | null {
  try {
    const value = JSON.parse(raw) as BusEvent;
    return value && (value.kind === "seats" || value.kind === "schedule-changed") ? value : null;
  } catch {
    return null;
  }
}

class PostgresBus implements EventBus {
  readonly backend = "postgres" as const;
  private listener: PgListener | null = null;

  async publish(event: BusEvent) {
    for (const part of chunk(event)) {
      await db.$executeRaw`SELECT pg_notify(${CHANNEL}, ${JSON.stringify(part)})`;
    }
  }

  async subscribe(handler: (event: BusEvent) => void, onReconnect: () => void) {
    this.listener = new PgListener("bus");
    this.listener.on(CHANNEL, (payload) => {
      const event = parse(payload);
      if (event) handler(event);
    });
    this.listener.onReconnect(onReconnect);
    await this.listener.start();
  }

  async close() {
    await this.listener?.stop();
  }
}

class RedisBus implements EventBus {
  readonly backend = "redis" as const;
  private readonly pub: Redis;
  private sub: Redis | null = null;

  constructor(private readonly url: string) {
    this.pub = createRedisClient("bus-pub", url);
  }

  async publish(event: BusEvent) {
    for (const part of chunk(event)) await this.pub.publish(CHANNEL, JSON.stringify(part));
  }

  async subscribe(handler: (event: BusEvent) => void, onReconnect: () => void) {
    // A connection in subscriber mode accepts only (P)SUBSCRIBE commands: it must be dedicated.
    const sub = createRedisClient("bus-sub", this.url);
    this.sub = sub;
    sub.on("message", (_channel: string, raw: string) => {
      const event = parse(raw);
      if (event) handler(event);
    });
    // SUBSCRIBE on every "ready", never straight after connecting: the client has no offline queue, so
    // a command sent before the connection is up is rejected, and ioredis only restores subscriptions
    // that once succeeded. Subscribing early therefore meant never receiving a single event.
    let waiting = true;
    const subscribed = new Promise<void>((resolve) => {
      sub.on("ready", () => {
        sub.subscribe(CHANNEL).then(
          () => {
            // Anything published before this point was missed, unless startup is still waiting on us.
            if (!waiting) onReconnect();
            resolve();
          },
          (err: Error) => logger.warn({ err: err.message }, "Bus subscribe failed; will retry on reconnect"),
        );
      });
    });
    // Bounded: an unreachable Redis must not stop the API from starting.
    await Promise.race([subscribed, delay(SUBSCRIBE_WAIT_MS, undefined, { ref: false })]);
    waiting = false;
  }

  async close() {
    await Promise.allSettled([this.pub.quit(), this.sub?.quit()]);
  }
}

let bus: EventBus | undefined;

export function eventBus(): EventBus {
  bus ??= config.redisUrl ? new RedisBus(config.redisUrl) : new PostgresBus();
  return bus;
}
