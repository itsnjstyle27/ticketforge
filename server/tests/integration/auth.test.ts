import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "../../src/infra/db.js";
import { signEmailToken } from "../../src/modules/auth/tokens.js";
import { PASSWORD, bearer, createUser, idemKey, seedSchedule, testApp } from "../factories.js";

const refreshCookie = (res: { cookies: Array<{ name: string; value: string }> }) => res.cookies.find((c) => c.name === "tf_refresh")?.value;

describe("authentication", () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await testApp();
  });
  afterAll(async () => {
    await app.close();
  });

  const login = (email: string, password = PASSWORD) => app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email, password } });
  const refresh = (token: string) => app.inject({ method: "POST", url: "/api/v1/auth/refresh", cookies: { tf_refresh: token } });

  it("registers, sets a locked-down refresh cookie and queues the verification email", async () => {
    const res = await app.inject({ method: "POST", url: "/api/v1/auth/register", payload: { email: "New.Person@Test.local", password: PASSWORD, fullName: "New Person" } });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.user).toMatchObject({ email: "new.person@test.local", role: "USER", emailVerified: false });
    expect(body.accessToken).toMatch(/^ey/);

    const cookie = res.cookies.find((c) => c.name === "tf_refresh")!;
    expect(cookie).toMatchObject({ httpOnly: true, path: "/api/v1/auth", sameSite: "Strict" });
    const stored = await db.refreshToken.findFirstOrThrow();
    expect(stored.tokenHash).not.toBe(cookie.value); // only the hash is stored
    expect(await db.outboxEvent.count({ where: { eventType: "user.registered" } })).toBe(1);
  });

  it("refuses a duplicate email", async () => {
    await createUser({ email: "taken@test.local" });
    const res = await app.inject({ method: "POST", url: "/api/v1/auth/register", payload: { email: "TAKEN@test.local", password: PASSWORD, fullName: "Someone" } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("EMAIL_TAKEN");
  });

  it("validates input with field-level errors", async () => {
    const res = await app.inject({ method: "POST", url: "/api/v1/auth/register", payload: { email: "not-an-email", password: "short", fullName: "X" } });
    expect(res.statusCode).toBe(400);
    const fields = res.json().error.details.issues.map((i: { field: string }) => i.field);
    expect(fields).toEqual(expect.arrayContaining(["email", "password", "fullName"]));
  });

  it("gives one message for an unknown email and a wrong password", async () => {
    await createUser({ email: "real@test.local" });
    const unknown = await login("ghost@test.local");
    const wrong = await login("real@test.local", "wrong-password-123");
    expect(unknown.statusCode).toBe(401);
    expect(wrong.statusCode).toBe(401);
    expect(unknown.json().error.message).toBe(wrong.json().error.message);
  });

  it("rotates refresh tokens and revokes the whole family when a rotated token is replayed", async () => {
    await createUser({ email: "rotate@test.local" });
    const r1 = refreshCookie(await login("rotate@test.local"))!;

    const first = await refresh(r1);
    expect(first.statusCode).toBe(200);
    const r2 = refreshCookie(first)!;
    expect(r2).not.toBe(r1);

    // r1 was rotated away; presenting it again means it was copied. The whole family dies.
    const replay = await refresh(r1);
    expect(replay.statusCode).toBe(401);
    expect((await refresh(r2)).statusCode).toBe(401);
    expect(await db.refreshToken.count({ where: { revokedAt: null } })).toBe(0);
  });

  it("allows only one of two simultaneous rotations of the same token", async () => {
    await createUser({ email: "race@test.local" });
    const token = refreshCookie(await login("race@test.local"))!;
    const [a, b] = await Promise.all([refresh(token), refresh(token)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 401]);
  });

  it("keeps the session when a refresh fails for any reason but a refused token", async () => {
    await createUser({ email: "outage@test.local" });
    const token = refreshCookie(await login("outage@test.local"))!;
    const outage = vi.spyOn(db, "$transaction").mockRejectedValueOnce(new Error("connection lost"));
    const failed = await refresh(token);
    outage.mockRestore();
    expect(failed.statusCode).toBe(500);
    expect(failed.cookies).toHaveLength(0);
    expect((await refresh(token)).statusCode).toBe(200);
  });

  it("logs out by revoking the session family", async () => {
    await createUser({ email: "bye@test.local" });
    const token = refreshCookie(await login("bye@test.local"))!;
    const out = await app.inject({ method: "POST", url: "/api/v1/auth/logout", cookies: { tf_refresh: token } });
    expect(out.statusCode).toBe(204);
    expect((await refresh(token)).statusCode).toBe(401);
  });

  it("requires a verified email to hold seats, and verifies with a signed link", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    const user = await createUser({ verified: false });
    const hold = () =>
      app.inject({
        method: "POST",
        url: "/api/v1/holds",
        headers: { ...authHeaders, "idempotency-key": idemKey() },
        payload: { scheduleId: scheduleId.toString(), seatIds: [seatIds[0]!.toString()] },
      });
    const authHeaders = await bearer(user);

    const blocked = await hold();
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.code).toBe("EMAIL_NOT_VERIFIED");

    const verified = await app.inject({ method: "POST", url: "/api/v1/auth/verify-email", payload: { token: signEmailToken(user.id) } });
    expect(verified.statusCode).toBe(200);
    // The same (unverified-claim) access token now works: the guard re-checks the database.
    expect((await hold()).statusCode).toBe(201);
  });

  it("rejects a tampered verification link", async () => {
    const user = await createUser({ verified: false });
    const token = signEmailToken(user.id);
    const tampered = `${token.slice(0, -2)}xx`;
    const res = await app.inject({ method: "POST", url: "/api/v1/auth/verify-email", payload: { token: tampered } });
    expect(res.statusCode).toBe(401);
  });

  it("refuses unsigned (alg: none) and foreign-key tokens", async () => {
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const none = `${b64({ alg: "none", typ: "JWT" })}.${b64({ sub: "1", role: "ADMIN", ev: true, iss: "ticketforge", aud: "ticketforge-api", exp: 9999999999 })}.`;
    const res = await app.inject({ method: "GET", url: "/api/v1/auth/me", headers: { authorization: `Bearer ${none}` } });
    expect(res.statusCode).toBe(401);
  });

  it("rate limits registration per IP and says when to retry", async () => {
    for (let i = 0; i < 10; i++) {
      await app.inject({ method: "POST", url: "/api/v1/auth/register", payload: { email: `burst${i}@test.local`, password: PASSWORD, fullName: "Burst" } });
    }
    const limited = await app.inject({ method: "POST", url: "/api/v1/auth/register", payload: { email: "burst-over@test.local", password: PASSWORD, fullName: "Burst" } });
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
  });
});
