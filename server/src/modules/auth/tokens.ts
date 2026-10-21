import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import type { Role } from "@ticketforge/shared";
import { config } from "../../config.js";
import { UnauthorizedError } from "../../errors.js";
import { type Db, db, transaction } from "../../infra/db.js";
import { logger } from "../../infra/logger.js";

export interface AuthUser {
  id: bigint;
  role: Role;
  emailVerified: boolean;
}

/**
 * Two tokens. The access token is a short-lived stateless JWT (fast to verify, not revocable, so it
 * lives 15 minutes and only in browser memory). The refresh token is an opaque random string in an
 * httpOnly cookie, stored hashed and therefore revocable.
 */
const ISSUER = "ticketforge";
const AUDIENCE = "ticketforge-api";
const accessKey = new TextEncoder().encode(config.auth.accessSecret);

export async function signAccessToken(user: AuthUser): Promise<{ token: string; expiresAt: Date }> {
  const expiresAt = new Date(Date.now() + config.auth.accessTtlSeconds * 1000);
  const token = await new SignJWT({ role: user.role, ev: user.emailVerified })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject(user.id.toString())
    .setJti(randomUUID())
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
    .sign(accessKey);
  return { token, expiresAt };
}

export async function verifyAccessToken(token: string): Promise<AuthUser> {
  try {
    // ALWAYS pin the algorithm. Without it, a token declaring "alg: none" (or an HMAC token where
    // RSA was expected) may be accepted: the classic JWT vulnerability.
    const { payload } = await jwtVerify(token, accessKey, { algorithms: ["HS256"], issuer: ISSUER, audience: AUDIENCE });
    const role = payload.role;
    if (typeof payload.sub !== "string" || !/^\d+$/.test(payload.sub) || (role !== "USER" && role !== "ADMIN")) {
      throw new Error("malformed claims");
    }
    return { id: BigInt(payload.sub), role, emailVerified: payload.ev === true };
  } catch {
    throw new UnauthorizedError("Invalid or expired token");
  }
}

// ---- Refresh tokens ---------------------------------------------------------------------------

const hashToken = (raw: string) => createHash("sha256").update(raw).digest("hex");

/** 256 random bits, not a JWT: it is checked against the database anyway, and claims would only leak. */
export async function issueRefreshToken(client: Db, userId: bigint, familyId: string = randomUUID()): Promise<string> {
  const raw = randomBytes(32).toString("base64url");
  await client.refreshToken.create({
    data: { userId, tokenHash: hashToken(raw), familyId, expiresAt: new Date(Date.now() + config.auth.refreshTtlSeconds * 1000) },
  });
  return raw;
}

type RotationOutcome =
  | { kind: "rotated"; user: { id: bigint; role: Role; emailVerifiedAt: Date | null }; raw: string }
  | { kind: "reused"; familyId: string; userId: bigint }
  | { kind: "invalid" };

/**
 * Rotate with reuse detection.
 *
 * The attack: a thief copies refresh token R1. The victim rotates R1 -> R2 (R1 revoked). The thief
 * presents R1: a revoked token being used can only mean it was copied, so the whole family is
 * revoked and both parties must sign in again. Revoking only R1 would leave the thief whatever they
 * had already rotated to.
 *
 * The revoke is a conditional UPDATE, so two concurrent rotations of one token cannot both succeed
 * (the loser re-evaluates `revoked_at IS NULL` after the winner commits and finds it false). The
 * client serialises its own refreshes across tabs, so a legitimate user never trips this.
 */
export async function rotateRefreshToken(raw: string): Promise<{ user: { id: bigint; role: Role; emailVerifiedAt: Date | null }; raw: string }> {
  const tokenHash = hashToken(raw);
  const outcome = await transaction<RotationOutcome>(async (tx) => {
    const existing = await tx.refreshToken.findUnique({
      where: { tokenHash },
      include: { user: { select: { id: true, role: true, emailVerifiedAt: true } } },
    });
    if (!existing || existing.expiresAt <= new Date()) return { kind: "invalid" };
    if (existing.revokedAt) return { kind: "reused", familyId: existing.familyId, userId: existing.userId };
    const revoked = await tx.$executeRaw`
      UPDATE refresh_token SET revoked_at = now() WHERE id = ${existing.id} AND revoked_at IS NULL`;
    if (revoked === 0) return { kind: "reused", familyId: existing.familyId, userId: existing.userId };
    const next = await issueRefreshToken(tx, existing.userId, existing.familyId);
    return { kind: "rotated", user: existing.user, raw: next };
  });

  if (outcome.kind === "rotated") return { user: outcome.user, raw: outcome.raw };
  if (outcome.kind === "reused") {
    // Committed outside the rotation transaction: throwing inside it would roll the revocation back.
    await db.refreshToken.updateMany({ where: { familyId: outcome.familyId, revokedAt: null }, data: { revokedAt: new Date() } });
    logger.warn({ userId: outcome.userId.toString(), familyId: outcome.familyId }, "SECURITY: refresh token reuse detected; family revoked");
    throw new UnauthorizedError("Your session was revoked. Please sign in again.");
  }
  throw new UnauthorizedError("Your session has expired. Please sign in again.");
}

export async function revokeRefreshFamily(raw: string): Promise<void> {
  const existing = await db.refreshToken.findUnique({ where: { tokenHash: hashToken(raw) }, select: { familyId: true } });
  if (!existing) return; // logging out of an unknown session is a no-op
  await db.refreshToken.updateMany({ where: { familyId: existing.familyId, revokedAt: null }, data: { revokedAt: new Date() } });
}

// ---- Email verification tokens ----------------------------------------------------------------

/**
 * Stateless, HMAC-signed `v1.<base64url(userId.expiry)>.<mac>`. Verifying twice is harmless, so it
 * needs no storage; its own secret means a leaked JWT key cannot mint verification links.
 */
export function signEmailToken(userId: bigint, ttlSeconds = 24 * 3600): string {
  const body = Buffer.from(`${userId}.${Math.floor(Date.now() / 1000) + ttlSeconds}`).toString("base64url");
  const mac = createHmac("sha256", config.auth.emailTokenSecret).update(`v1.${body}`).digest("base64url");
  return `v1.${body}.${mac}`;
}

export function verifyEmailToken(token: string): bigint | null {
  const [version, body, mac] = token.split(".");
  if (version !== "v1" || !body || !mac) return null;
  const expected = Buffer.from(createHmac("sha256", config.auth.emailTokenSecret).update(`v1.${body}`).digest("base64url"));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  const [id, expiry] = Buffer.from(body, "base64url").toString("utf8").split(".");
  if (!id || !/^\d+$/.test(id) || !expiry || Number(expiry) < Date.now() / 1000) return null;
  return BigInt(id);
}
