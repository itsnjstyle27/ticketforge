import type { FastifyReply, FastifyRequest } from "fastify";
import type { Role } from "@ticketforge/shared";
import { config } from "../config.js";
import { EmailNotVerifiedError, ForbiddenError, UnauthorizedError } from "../errors.js";
import { db } from "../infra/db.js";
import { type AuthUser, verifyAccessToken } from "../modules/auth/tokens.js";

declare module "fastify" {
  interface FastifyRequest {
    user?: AuthUser;
  }
}

function bearer(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  return header?.startsWith("Bearer ") ? header.slice(7) : null;
}

export async function requireAuth(request: FastifyRequest, _reply: FastifyReply) {
  const token = bearer(request);
  if (!token) throw new UnauthorizedError("Missing bearer token");
  request.user = await verifyAccessToken(token);
}

/** Populate request.user when a valid token is present; browse anonymously otherwise. */
export async function optionalAuth(request: FastifyRequest, _reply: FastifyReply) {
  const token = bearer(request);
  if (!token) return;
  try {
    request.user = await verifyAccessToken(token);
  } catch {
    // An expired token on a public page means "anonymous", not an error.
  }
}

export function requireRole(...roles: Role[]) {
  return async function roleGuard(request: FastifyRequest, _reply: FastifyReply) {
    if (!request.user) throw new UnauthorizedError();
    if (!roles.includes(request.user.role)) throw new ForbiddenError();
  };
}

/**
 * Booking requires a verified email: the cheapest meaningful defence against throwaway accounts.
 * The token's claim is trusted when true; when false the database is asked, so a user who just
 * clicked the link does not have to wait for a token refresh.
 */
export async function requireVerifiedEmail(request: FastifyRequest, _reply: FastifyReply) {
  if (!config.auth.requireEmailVerification) return;
  const user = currentUser(request);
  if (user.emailVerified) return;
  const row = await db.user.findUnique({ where: { id: user.id }, select: { emailVerifiedAt: true } });
  if (!row?.emailVerifiedAt) throw new EmailNotVerifiedError();
}

export function currentUser(request: FastifyRequest): AuthUser {
  if (!request.user) throw new UnauthorizedError();
  return request.user;
}
