import type { LoginInput, PublicUser, RegisterInput, Role } from "@ticketforge/shared";
import { ConflictError, NotFoundError, UnauthorizedError } from "../../errors.js";
import { db, isUniqueViolation, transaction } from "../../infra/db.js";
import { enqueue } from "../../infra/outbox.js";
import { dummyHash, hashPassword, verifyPassword } from "./password.js";
import { issueRefreshToken, rotateRefreshToken, signAccessToken, verifyEmailToken } from "./tokens.js";

type UserRow = { id: bigint; email: string; fullName: string; role: Role; emailVerifiedAt: Date | null };

export function toPublicUser(u: UserRow): PublicUser {
  return { id: u.id.toString(), email: u.email, fullName: u.fullName, role: u.role, emailVerified: u.emailVerifiedAt !== null };
}

async function accessFor(u: UserRow) {
  const { token, expiresAt } = await signAccessToken({ id: u.id, role: u.role, emailVerified: u.emailVerifiedAt !== null });
  return { accessToken: token, accessTokenExpiresAt: expiresAt.toISOString() };
}

const userSelect = { id: true, email: true, fullName: true, role: true, emailVerifiedAt: true, passwordHash: true } as const;

/**
 * Registration necessarily reveals that an email is taken (the UX is broken otherwise). That is a
 * real enumeration vector, mitigated with rate limiting rather than pretended away.
 */
export async function register(input: RegisterInput) {
  const email = input.email.toLowerCase().trim();
  const passwordHash = await hashPassword(input.password);
  try {
    const user = await transaction(async (tx) => {
      const created = await tx.user.create({ data: { email, passwordHash, fullName: input.fullName }, select: userSelect });
      // The verification email is a side effect: recorded as intent in the same transaction.
      await enqueue(tx, { eventType: "user.registered", aggregate: "user", aggregateId: created.id.toString(), payload: { userId: created.id.toString() } });
      return created;
    });
    const refreshToken = await issueRefreshToken(db, user.id);
    return { user: toPublicUser(user), ...(await accessFor(user)), refreshToken };
  } catch (err) {
    if (isUniqueViolation(err)) throw new ConflictError("An account with that email already exists", undefined, "EMAIL_TAKEN");
    throw err;
  }
}

export async function login(input: LoginInput) {
  const email = input.email.toLowerCase().trim();
  const user = await db.user.findUnique({ where: { email }, select: userSelect });
  if (!user) {
    // Pay the Argon2 cost anyway: an instant "no such user" response enumerates emails by timing.
    await verifyPassword(await dummyHash(), input.password);
    throw new UnauthorizedError("Invalid email or password");
  }
  // One message for both failures, deliberately.
  if (!(await verifyPassword(user.passwordHash, input.password))) throw new UnauthorizedError("Invalid email or password");
  const refreshToken = await issueRefreshToken(db, user.id);
  return { user: toPublicUser(user), ...(await accessFor(user)), refreshToken };
}

export async function refresh(rawToken: string) {
  const { user: rotated, raw } = await rotateRefreshToken(rawToken);
  const user = await db.user.findUniqueOrThrow({ where: { id: rotated.id }, select: userSelect });
  return { user: toPublicUser(user), ...(await accessFor(user)), refreshToken: raw };
}

export async function me(userId: bigint): Promise<PublicUser> {
  const user = await db.user.findUnique({ where: { id: userId }, select: userSelect });
  if (!user) throw new NotFoundError("User");
  return toPublicUser(user);
}

export async function verifyEmail(token: string): Promise<{ verified: true; email: string }> {
  const userId = verifyEmailToken(token);
  if (userId === null) throw new UnauthorizedError("This verification link is invalid or has expired");
  const user = await db.user.findUnique({ where: { id: userId }, select: { email: true, emailVerifiedAt: true } });
  if (!user) throw new UnauthorizedError("This verification link is invalid or has expired");
  // Idempotent: clicking the link twice is fine.
  if (!user.emailVerifiedAt) await db.user.updateMany({ where: { id: userId, emailVerifiedAt: null }, data: { emailVerifiedAt: new Date() } });
  return { verified: true, email: user.email };
}

export async function resendVerification(userId: bigint): Promise<{ sent: boolean }> {
  return transaction(async (tx) => {
    const user = await tx.user.findUnique({ where: { id: userId }, select: { emailVerifiedAt: true } });
    if (!user || user.emailVerifiedAt) return { sent: false };
    await enqueue(tx, { eventType: "user.registered", aggregate: "user", aggregateId: userId.toString(), payload: { userId: userId.toString() } });
    return { sent: true };
  });
}
