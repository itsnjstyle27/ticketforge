import { Redis } from "ioredis";
import { config } from "../config.js";
import { logger } from "./logger.js";

/**
 * The key-value port for everything Redis does here: caching, stampede locks, rate limiting and the
 * fast-reject bitmap. None of it is authoritative. PostgreSQL is the sole source of truth for seat
 * state; if this store is wiped or unreachable the system stays correct, only slower.
 *
 * Without REDIS_URL an in-process implementation is used (one API node, local development). Methods
 * may throw on backend failure; each caller decides what failure means (miss, fail open, ...).
 */
export interface KeyValueStore {
  readonly backend: "redis" | "memory";
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  /** SET NX EX: true if this caller created the key. */
  setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  del(...keys: string[]): Promise<void>;
  /** Atomic sliding-window admission: prune, count, admit. */
  slidingWindow(key: string, limit: number, windowMs: number): Promise<{ allowed: boolean; retryAfterSeconds: number }>;
  /** Bit i, MSB-first per byte (Redis GETBIT/SETBIT semantics). null when the key does not exist. */
  getBits(key: string, indexes: number[]): Promise<number[] | null>;
  setBits(key: string, indexes: number[], value: 0 | 1): Promise<void>;
  /** Replace the whole bitmap atomically. */
  putBitmap(key: string, bitmap: Buffer, ttlSeconds: number): Promise<void>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

/**
 * Sliding window in one Lua script. The check-and-increment must be atomic: GET then INCR from the
 * application is itself a race (two requests both read 9, both pass a limit of 10). A sorted set of
 * timestamps also avoids the fixed-window flaw of allowing 2x the limit across a boundary.
 */
const SLIDING_WINDOW_LUA = `
local key    = KEYS[1]
local now    = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit  = tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', key, 0, now - window)
local count = redis.call('ZCARD', key)
if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local retry = window - (now - tonumber(oldest[2]))
  return {0, math.ceil(retry / 1000)}
end
redis.call('ZADD', key, now, now .. ':' .. ARGV[4])
redis.call('PEXPIRE', key, window)
return {1, 0}
`;

export function createRedisClient(name: string, url: string): Redis {
  const client = new Redis(url, {
    // Fail fast instead of queueing: a request waiting on a dead cache is worse than a cache miss.
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    connectTimeout: 2_000,
    retryStrategy: (times) => Math.min(times * 200, 3_000),
    lazyConnect: false,
  });
  let lastLogged = 0;
  client.on("error", (err) => {
    // Throttled: a down Redis would otherwise log on every retry.
    if (Date.now() - lastLogged > 10_000) {
      lastLogged = Date.now();
      logger.warn({ err: err.message, client: name }, "Redis unavailable; continuing without it (PostgreSQL remains the source of truth)");
    }
  });
  return client;
}

class RedisStore implements KeyValueStore {
  readonly backend = "redis" as const;
  private seq = 0;

  constructor(private readonly client: Redis) {}

  get(key: string) {
    return this.client.get(key);
  }

  async set(key: string, value: string, ttlSeconds: number) {
    await this.client.set(key, value, "EX", ttlSeconds);
  }

  async setIfAbsent(key: string, value: string, ttlSeconds: number) {
    return (await this.client.set(key, value, "EX", ttlSeconds, "NX")) === "OK";
  }

  async del(...keys: string[]) {
    if (keys.length > 0) await this.client.del(...keys);
  }

  async slidingWindow(key: string, limit: number, windowMs: number) {
    const member = `${process.pid}-${++this.seq}-${Math.random().toString(36).slice(2, 8)}`;
    const [allowed, retry] = (await this.client.eval(SLIDING_WINDOW_LUA, 1, key, Date.now(), windowMs, limit, member)) as [number, number];
    return { allowed: allowed === 1, retryAfterSeconds: retry };
  }

  async getBits(key: string, indexes: number[]) {
    const pipeline = this.client.pipeline();
    pipeline.exists(key);
    for (const i of indexes) pipeline.getbit(key, i);
    const results = (await pipeline.exec()) ?? [];
    if (results.some(([err]) => err)) throw results.find(([err]) => err)![0];
    if (results[0]?.[1] === 0) return null;
    return results.slice(1).map(([, bit]) => Number(bit));
  }

  async setBits(key: string, indexes: number[], value: 0 | 1) {
    if (indexes.length === 0) return;
    const pipeline = this.client.pipeline();
    // Only touch an existing bitmap: creating a partial one would read as "all other seats free",
    // which is safe but makes the fast path useless until the next full rebuild.
    for (const i of indexes) pipeline.eval("if redis.call('EXISTS', KEYS[1]) == 1 then return redis.call('SETBIT', KEYS[1], ARGV[1], ARGV[2]) end return 0", 1, key, i, value);
    await pipeline.exec();
  }

  async putBitmap(key: string, bitmap: Buffer, ttlSeconds: number) {
    await this.client.set(key, bitmap, "EX", ttlSeconds);
  }

  async ping() {
    try {
      return (await this.client.ping()) === "PONG";
    } catch {
      return false;
    }
  }

  async close() {
    await this.client.quit().catch(() => this.client.disconnect());
  }
}

type Entry = { value: string | Buffer; expiresAt: number };

/** In-process equivalent with the same semantics, for a single node without Redis. */
class MemoryStore implements KeyValueStore {
  readonly backend = "memory" as const;
  private readonly map = new Map<string, Entry>();
  private readonly windows = new Map<string, number[]>();
  private readonly sweeper: NodeJS.Timeout;

  constructor() {
    this.sweeper = setInterval(() => this.sweep(), 30_000);
    this.sweeper.unref();
  }

  private live(key: string): Entry | undefined {
    const entry = this.map.get(key);
    if (entry && entry.expiresAt <= Date.now()) {
      this.map.delete(key);
      return undefined;
    }
    return entry;
  }

  private sweep() {
    const now = Date.now();
    for (const [key, entry] of this.map) if (entry.expiresAt <= now) this.map.delete(key);
    for (const [key, hits] of this.windows) if (hits.length === 0 || hits[hits.length - 1]! < now - 3_600_000) this.windows.delete(key);
  }

  async get(key: string) {
    const entry = this.live(key);
    return entry ? entry.value.toString() : null;
  }

  async set(key: string, value: string, ttlSeconds: number) {
    this.map.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
  }

  async setIfAbsent(key: string, value: string, ttlSeconds: number) {
    if (this.live(key)) return false;
    await this.set(key, value, ttlSeconds);
    return true;
  }

  async del(...keys: string[]) {
    for (const key of keys) this.map.delete(key);
  }

  async slidingWindow(key: string, limit: number, windowMs: number) {
    const now = Date.now();
    const hits = (this.windows.get(key) ?? []).filter((t) => t > now - windowMs);
    if (hits.length >= limit) {
      this.windows.set(key, hits);
      return { allowed: false, retryAfterSeconds: Math.ceil((windowMs - (now - hits[0]!)) / 1000) };
    }
    hits.push(now);
    this.windows.set(key, hits);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  async getBits(key: string, indexes: number[]) {
    const entry = this.live(key);
    if (!entry) return null;
    const buf = Buffer.isBuffer(entry.value) ? entry.value : Buffer.from(entry.value);
    return indexes.map((i) => ((buf[i >> 3] ?? 0) >> (7 - (i & 7))) & 1);
  }

  async setBits(key: string, indexes: number[], value: 0 | 1) {
    const entry = this.live(key);
    if (!entry || !Buffer.isBuffer(entry.value)) return;
    let buf = entry.value;
    const needed = (Math.max(...indexes) >> 3) + 1;
    if (buf.length < needed) buf = Buffer.concat([buf, Buffer.alloc(needed - buf.length)]);
    for (const i of indexes) {
      const mask = 1 << (7 - (i & 7));
      buf[i >> 3] = value ? buf[i >> 3]! | mask : buf[i >> 3]! & ~mask;
    }
    entry.value = buf;
  }

  async putBitmap(key: string, bitmap: Buffer, ttlSeconds: number) {
    this.map.set(key, { value: Buffer.from(bitmap), expiresAt: Date.now() + ttlSeconds * 1000 });
  }

  async ping() {
    return true;
  }

  async close() {
    clearInterval(this.sweeper);
    this.map.clear();
    this.windows.clear();
  }
}

let store: KeyValueStore | undefined;

export function kv(): KeyValueStore {
  store ??= config.redisUrl ? new RedisStore(createRedisClient("kv", config.redisUrl)) : new MemoryStore();
  return store;
}

/** Tests swap in a fresh store (or a failing one, to prove Redis is not a correctness dependency). */
export function setKeyValueStoreForTests(next: KeyValueStore | undefined) {
  store = next;
}

export function createMemoryStore(): KeyValueStore {
  return new MemoryStore();
}

export function createRedisStore(url: string): KeyValueStore {
  return new RedisStore(createRedisClient("kv", url));
}
