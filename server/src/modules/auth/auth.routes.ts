import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { loginSchema, registerSchema } from "@ticketforge/shared";
import { config } from "../../config.js";
import { UnauthorizedError } from "../../errors.js";
import { currentUser, requireAuth } from "../../http/auth.js";
import { rateLimit } from "../../http/rate-limit.js";
import * as auth from "./auth.service.js";
import { revokeRefreshFamily } from "./tokens.js";

/**
 * The refresh cookie: httpOnly (unreadable by any script, so XSS cannot steal it), SameSite=Strict
 * (never sent cross-site, which handles CSRF for it) and scoped to /api/v1/auth (never sent to any
 * other endpoint). The access token lives only in browser memory and travels in a header.
 */
const REFRESH_COOKIE = "tf_refresh";
const COOKIE_PATH = "/api/v1/auth";
/**
 * A readable hint ("a session probably exists"), carrying no secret. The SPA can't see the httpOnly
 * refresh cookie, so without this it would call /refresh on every page load just to learn it is
 * anonymous.
 */
const SESSION_HINT = "tf_session";

function setRefreshCookie(reply: FastifyReply, token: string) {
  reply.setCookie(REFRESH_COOKIE, token, {
    httpOnly: true,
    secure: config.isProd,
    sameSite: "strict",
    path: COOKIE_PATH,
    maxAge: config.auth.refreshTtlSeconds,
  });
  reply.setCookie(SESSION_HINT, "1", { httpOnly: false, secure: config.isProd, sameSite: "strict", path: "/", maxAge: config.auth.refreshTtlSeconds });
}

function clearSessionCookies(reply: FastifyReply) {
  reply.clearCookie(REFRESH_COOKIE, { path: COOKIE_PATH });
  reply.clearCookie(SESSION_HINT, { path: "/" });
}

export async function authRoutes(app: FastifyInstance) {
  app.post("/register", { preHandler: [rateLimit({ key: "register", limit: 10, windowSec: 3600 })] }, async (request, reply) => {
    const { refreshToken, ...session } = await auth.register(registerSchema.parse(request.body));
    setRefreshCookie(reply, refreshToken);
    return reply.status(201).send(session);
  });

  app.post("/login", { preHandler: [rateLimit({ key: "login", limit: config.auth.loginPerMinute, windowSec: 60 })] }, async (request, reply) => {
    const { refreshToken, ...session } = await auth.login(loginSchema.parse(request.body));
    setRefreshCookie(reply, refreshToken);
    return session;
  });

  app.post("/refresh", { preHandler: [rateLimit({ key: "refresh", limit: 60, windowSec: 60 })] }, async (request, reply) => {
    const token = request.cookies[REFRESH_COOKIE];
    if (!token) {
      clearSessionCookies(reply);
      throw new UnauthorizedError("No session");
    }
    try {
      const { refreshToken, ...session } = await auth.refresh(token);
      setRefreshCookie(reply, refreshToken);
      return session;
    } catch (err) {
      // Only a refused token ends the session; a database hiccup must not sign the user out.
      if (err instanceof UnauthorizedError) clearSessionCookies(reply);
      throw err;
    }
  });

  app.post("/logout", async (request, reply) => {
    const token = request.cookies[REFRESH_COOKIE];
    if (token) await revokeRefreshFamily(token);
    clearSessionCookies(reply);
    return reply.status(204).send();
  });

  app.get("/me", { preHandler: [requireAuth] }, async (request) => auth.me(currentUser(request).id));

  app.post("/verify-email", { preHandler: [rateLimit({ key: "verify-email", limit: 20, windowSec: 3600 })] }, async (request) => {
    const { token } = z.object({ token: z.string().min(10).max(500) }).parse(request.body);
    return auth.verifyEmail(token);
  });

  app.post(
    "/resend-verification",
    { preHandler: [requireAuth, rateLimit({ key: "resend-verification", limit: 3, windowSec: 3600, by: "user" })] },
    async (request) => auth.resendVerification(currentUser(request).id),
  );
}
