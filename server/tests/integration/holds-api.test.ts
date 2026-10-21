import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../../src/infra/db.js";
import { registry } from "../../src/infra/metrics.js";
import { bearer, createUser, idemKey, seedSchedule, testApp } from "../factories.js";

async function metricValue(name: string, labels: Record<string, string>): Promise<number> {
  const metric = (await registry.getMetricsAsJSON()).find((m) => m.name === name);
  const sample = metric?.values.find((v) => Object.entries(labels).every(([k, val]) => v.labels[k] === val));
  return Number(sample?.value ?? 0);
}

describe("the hold API surface", () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await testApp();
  });
  afterAll(async () => {
    await app.close();
  });

  const postHold = async (user: { id: bigint; role: "USER" | "ADMIN"; emailVerifiedAt: Date | null }, payload: object, key = idemKey()) =>
    app.inject({ method: "POST", url: "/api/v1/holds", headers: { ...(await bearer(user)), "idempotency-key": key }, payload });

  it("holds seats and returns a countdown anchored to server time", async () => {
    const { scheduleId, seatIds, priceMinor } = await seedSchedule({ rows: 1, seatsPerRow: 10 });
    const user = await createUser();
    const res = await postHold(user, { scheduleId: scheduleId.toString(), seatIds: [seatIds[0]!.toString(), seatIds[1]!.toString()] });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.totalMinor).toBe(priceMinor * 2);
    expect(body.seats.map((s: { label: string }) => s.label)).toEqual(["Main A1", "Main A2"]);
    expect(new Date(body.expiresAt).getTime() - new Date(body.serverTime).getTime()).toBeGreaterThan(470_000);
  });

  it("replays the stored response for a retried Idempotency-Key instead of holding twice", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 10 });
    const user = await createUser();
    const key = idemKey();
    const payload = { scheduleId: scheduleId.toString(), seatIds: [seatIds[0]!.toString()] };

    const first = await postHold(user, payload, key);
    const retry = await postHold(user, payload, key);
    expect(first.statusCode).toBe(201);
    expect(retry.statusCode).toBe(201);
    expect(retry.headers["idempotent-replay"]).toBe("true");
    expect(retry.json().holdId).toBe(first.json().holdId);
    expect(await db.seatHold.count()).toBe(1);
  });

  it("refuses to reuse a key for a different request", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 10 });
    const user = await createUser();
    const key = idemKey();
    await postHold(user, { scheduleId: scheduleId.toString(), seatIds: [seatIds[0]!.toString()] }, key);
    const reused = await postHold(user, { scheduleId: scheduleId.toString(), seatIds: [seatIds[5]!.toString()] }, key);
    expect(reused.statusCode).toBe(409);
    expect(reused.json().error.code).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("treats concurrent duplicates as in-progress, and takes over a key whose owner died", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 10 });
    const user = await createUser();
    const key = idemKey();
    const payload = { scheduleId: scheduleId.toString(), seatIds: [seatIds[0]!.toString()] };

    const [a, b] = await Promise.all([postHold(user, payload, key), postHold(user, payload, key)]);
    const codes = [a.statusCode, b.statusCode];
    // One request did the work; the duplicate either saw IN_PROGRESS (409) or replayed (201).
    expect(codes).toContain(201);
    expect(codes.every((c) => c === 201 || c === 409)).toBe(true);
    expect(await db.seatHold.count()).toBe(1);

    // A claim left IN_PROGRESS by a crashed process is taken over once its lease lapses.
    const orphanKey = idemKey();
    const other = { scheduleId: scheduleId.toString(), seatIds: [seatIds[4]!.toString()] };
    const { createHash } = await import("node:crypto");
    await db.idempotencyKey.create({
      data: {
        userId: user.id,
        key: orphanKey,
        endpoint: "POST /api/v1/holds",
        requestHash: createHash("sha256").update(JSON.stringify(other)).digest("hex"),
        lockedUntil: new Date(Date.now() - 1000),
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    expect((await postHold(user, other, orphanKey)).statusCode).toBe(201);
  });

  it("requires an Idempotency-Key", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    const user = await createUser();
    const res = await app.inject({ method: "POST", url: "/api/v1/holds", headers: await bearer(user), payload: { scheduleId: scheduleId.toString(), seatIds: [seatIds[0]!.toString()] } });
    expect(res.statusCode).toBe(400);
  });

  it("enforces per-user limits inside the transaction, even under parallel requests", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 2, seatsPerRow: 10 });
    const user = await createUser();
    const results = await Promise.all(
      [0, 2, 4, 6, 8].map((i) => postHold(user, { scheduleId: scheduleId.toString(), seatIds: [seatIds[i]!.toString()] })),
    );
    // MAX_ACTIVE_HOLDS_PER_USER = 2: ten parallel requests cannot all count zero and pass.
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(2);
    expect(results.filter((r) => r.statusCode === 409).every((r) => r.json().error.code === "HOLD_LIMIT")).toBe(true);

    const tooMany = await postHold(await createUser(), { scheduleId: scheduleId.toString(), seatIds: seatIds.slice(10, 19).map(String) });
    expect(tooMany.statusCode).toBe(400);
  });

  it("refuses holds before sales open", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 5, salesOpenInMinutes: 30 });
    const res = await postHold(await createUser(), { scheduleId: scheduleId.toString(), seatIds: [seatIds[0]!.toString()] });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("SALES_NOT_OPEN");
  });

  it("releases a hold for its owner only; anyone else gets 404, never 403", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    const owner = await createUser();
    const stranger = await createUser();
    const { holdId } = (await postHold(owner, { scheduleId: scheduleId.toString(), seatIds: [seatIds[0]!.toString()] })).json();

    expect((await app.inject({ method: "GET", url: `/api/v1/holds/${holdId}`, headers: await bearer(stranger) })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: `/api/v1/holds/${holdId}`, headers: await bearer(stranger) })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: `/api/v1/holds/${holdId}`, headers: await bearer(owner) })).statusCode).toBe(204);
    expect(await db.seatInventory.count({ where: { scheduleId, status: "AVAILABLE" } })).toBe(5);
    // Releasing again is a no-op, and the reservation is gone.
    expect((await app.inject({ method: "DELETE", url: `/api/v1/holds/${holdId}`, headers: await bearer(owner) })).statusCode).toBe(204);
    expect((await app.inject({ method: "GET", url: `/api/v1/holds/${holdId}`, headers: await bearer(owner) })).statusCode).toBe(410);
  });

  it("rejects an obviously-taken seat on the fast path, before PostgreSQL", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    await postHold(await createUser(), { scheduleId: scheduleId.toString(), seatIds: [seatIds[0]!.toString()] });
    // A seat-map read rebuilds the status snapshot and re-baselines the bitmap from it.
    await app.inject({ method: "GET", url: `/api/v1/schedules/${scheduleId}/seatmap` });

    const before = await metricValue("hold_attempts_total", { outcome: "fast_reject" });
    const res = await postHold(await createUser(), { scheduleId: scheduleId.toString(), seatIds: [seatIds[0]!.toString()] });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.details.unavailableSeatIds).toEqual([seatIds[0]!.toString()]);
    expect(await metricValue("hold_attempts_total", { outcome: "fast_reject" })).toBe(before + 1);
  });

  it("finds the best contiguous seats", async () => {
    const { scheduleId } = await seedSchedule({ rows: 3, seatsPerRow: 10 });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/holds/best-available",
      headers: { ...(await bearer(await createUser())), "idempotency-key": idemKey() },
      payload: { scheduleId: scheduleId.toString(), quantity: 3 },
    });
    expect(res.statusCode).toBe(201);
    const labels = res.json().seats.map((s: { label: string }) => s.label);
    // Front row, centred.
    expect(labels).toEqual(["Main A4", "Main A5", "Main A6"]);
  });
});
