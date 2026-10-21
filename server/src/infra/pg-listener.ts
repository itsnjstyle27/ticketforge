import pg from "pg";
import { config } from "../config.js";
import { logger } from "./logger.js";

/**
 * A dedicated PostgreSQL connection in LISTEN mode, with reconnection. Used to wake the outbox
 * dispatcher the instant an outbox row commits, and as the event bus when there is no Redis.
 *
 * Notifications sent while disconnected are lost (NOTIFY is not a queue), so every consumer has a
 * recovery path: the dispatcher also polls, and realtime clients are told to re-sync on reconnect.
 */
export class PgListener {
  private client: pg.Client | null = null;
  private stopped = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private attempts = 0;
  private readonly handlers = new Map<string, Set<(payload: string) => void>>();
  private readonly reconnectHandlers = new Set<() => void>();

  constructor(private readonly name: string) {}

  /** Channel names are internal constants, never user input (identifiers cannot be parameterised). */
  on(channel: string, handler: (payload: string) => void) {
    if (!/^[a-z_]+$/.test(channel)) throw new Error(`Invalid channel name: ${channel}`);
    let set = this.handlers.get(channel);
    if (!set) this.handlers.set(channel, (set = new Set()));
    set.add(handler);
  }

  onReconnect(handler: () => void) {
    this.reconnectHandlers.add(handler);
  }

  async start() {
    await this.connect(false);
  }

  private async connect(isReconnect: boolean) {
    if (this.stopped) return;
    // Always a direct connection: a LISTEN cannot survive PgBouncer's transaction pooling.
    const client = new pg.Client({ connectionString: config.databaseDirectUrl, keepAlive: true, application_name: `ticketforge-${this.name}` });
    client.on("notification", (msg) => {
      for (const handler of this.handlers.get(msg.channel) ?? []) {
        try {
          handler(msg.payload ?? "");
        } catch (err) {
          logger.error({ err, channel: msg.channel }, "LISTEN handler failed");
        }
      }
    });
    const onDown = (err?: Error) => {
      if (this.client !== client) return;
      this.client = null;
      if (!this.stopped) {
        logger.warn({ err: err?.message, listener: this.name }, "LISTEN connection lost; reconnecting");
        this.scheduleReconnect();
      }
    };
    client.on("error", onDown);
    client.on("end", () => onDown());
    try {
      await client.connect();
      for (const channel of this.handlers.keys()) await client.query(`LISTEN ${channel}`);
      this.client = client;
      this.attempts = 0;
      if (isReconnect) for (const handler of this.reconnectHandlers) handler();
    } catch (err) {
      await client.end().catch(() => undefined);
      if (!isReconnect && !this.stopped) throw err;
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect() {
    if (this.reconnectTimer || this.stopped) return;
    const delay = Math.min(250 * 2 ** this.attempts++, 5_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect(true);
    }, delay);
  }

  async stop() {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const client = this.client;
    this.client = null;
    await client?.end().catch(() => undefined);
  }
}
