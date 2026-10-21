import { afterAll, describe, expect, it } from "vitest";
import { type KeyValueStore, createMemoryStore, createRedisStore } from "../../src/infra/kv.js";
import { statusToBitmap } from "../../src/modules/catalog/seatmap.service.js";

/**
 * One contract, two implementations. The in-process fallback must behave like Redis (same sliding
 * window, same MSB-first bit order as GETBIT/SETBIT), or local development would test a different
 * system. The Redis half runs wherever REDIS_URL is set (CI provides a real Redis).
 */
const stores: Array<[string, () => KeyValueStore]> = [["memory", createMemoryStore]];
if (process.env.REDIS_URL) stores.push(["redis", () => createRedisStore(process.env.REDIS_URL!)]);

describe.each(stores)("key-value store contract: %s", (_name, make) => {
  const store = make();
  const ns = `test:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  afterAll(async () => {
    await store.close();
  });

  it("gets, sets with a TTL and deletes", async () => {
    await store.set(`${ns}:a`, "1", 60);
    expect(await store.get(`${ns}:a`)).toBe("1");
    await store.del(`${ns}:a`);
    expect(await store.get(`${ns}:a`)).toBeNull();
    await store.set(`${ns}:short`, "x", 1);
    await new Promise((r) => setTimeout(r, 1100));
    expect(await store.get(`${ns}:short`)).toBeNull();
  });

  it("lets exactly one caller win setIfAbsent", async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => store.setIfAbsent(`${ns}:lock`, "1", 5)));
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("admits exactly `limit` requests per sliding window, atomically", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => store.slidingWindow(`${ns}:rl`, 5, 60_000)));
    expect(results.filter((r) => r.allowed)).toHaveLength(5);
    const denied = results.find((r) => !r.allowed)!;
    expect(denied.retryAfterSeconds).toBeGreaterThan(0);
    expect(denied.retryAfterSeconds).toBeLessThanOrEqual(60);
  });

  it("stores the seat bitmap MSB-first, like Redis GETBIT", async () => {
    const status = "AHSAAAAAB"; // 9 seats: bits 1, 2 and 8 taken
    await store.putBitmap(`${ns}:bm`, statusToBitmap(status), 60);
    expect(await store.getBits(`${ns}:bm`, [0, 1, 2, 3, 8])).toEqual([0, 1, 1, 0, 1]);
    await store.setBits(`${ns}:bm`, [0], 1);
    await store.setBits(`${ns}:bm`, [1], 0);
    expect(await store.getBits(`${ns}:bm`, [0, 1, 2])).toEqual([1, 0, 1]);
    expect(await store.getBits(`${ns}:missing`, [0])).toBeNull();
    // Updating a missing bitmap must not create a partial one (it would read as "all free").
    await store.setBits(`${ns}:missing`, [3], 1);
    expect(await store.getBits(`${ns}:missing`, [3])).toBeNull();
  });
});
