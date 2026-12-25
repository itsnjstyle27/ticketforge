import type { ApiErrorBody, AuthResponse } from "@ticketforge/shared";

/**
 * The API client. The access token lives ONLY in this module's memory: anything in localStorage is
 * readable by every script on the page, so one XSS in any dependency would leak every session. A
 * page reload loses it, and the httpOnly refresh cookie quietly gets a new one on boot.
 */
let accessToken: string | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
const sessionListeners = new Set<(session: AuthResponse | null) => void>();

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
    readonly requestId?: string,
  ) {
    super(message);
  }
}

export function getAccessToken() {
  return accessToken;
}

export function onSessionChange(listener: (session: AuthResponse | null) => void) {
  sessionListeners.add(listener);
  return () => sessionListeners.delete(listener);
}

export function applySession(session: AuthResponse | null) {
  accessToken = session?.accessToken ?? null;
  if (refreshTimer) clearTimeout(refreshTimer);
  if (session) {
    // Refresh a minute before expiry so requests never meet an expired token mid-checkout.
    const delay = Math.max(new Date(session.accessTokenExpiresAt).getTime() - Date.now() - 60_000, 5_000);
    refreshTimer = setTimeout(() => void refreshSession(), delay);
  }
  for (const listener of sessionListeners) listener(session);
}

let inflightRefresh: Promise<boolean> | null = null;

/**
 * Exactly one refresh at a time, across every tab. Refresh tokens rotate and a reused one revokes the
 * whole family (theft detection), so two tabs refreshing with the same cookie would log the user out.
 * A Web Lock serialises them: the second tab runs after the first, by which time the cookie jar holds
 * the rotated token. Within a tab, concurrent callers (StrictMode, parallel 401s) share one promise.
 */
export function refreshSession(): Promise<boolean> {
  inflightRefresh ??= (async () => {
    const run = async () => {
      const res = await fetch("/api/v1/auth/refresh", { method: "POST", credentials: "same-origin" });
      if (!res.ok) {
        // Only a refused session signs the user out. After a server error the next call tries again.
        if (res.status === 401) applySession(null);
        return false;
      }
      applySession((await res.json()) as AuthResponse);
      return true;
    };
    try {
      return "locks" in navigator ? await navigator.locks.request("ticketforge-refresh", run) : await run();
    } catch {
      return false;
    } finally {
      inflightRefresh = null;
    }
  })();
  return inflightRefresh;
}

interface RequestOptions {
  method?: "GET" | "POST" | "DELETE";
  body?: unknown;
  /** For endpoints that create things or move money. Reuse the same key when retrying the same intent. */
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export async function api<T>(path: string, options: RequestOptions = {}, retried = false): Promise<T> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  if (options.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;

  const res = await fetch(`/api/v1${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    credentials: "same-origin",
    signal: options.signal,
  });

  if (res.status === 401 && accessToken && !retried && !path.startsWith("/auth/")) {
    if (await refreshSession()) return api<T>(path, options, true);
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  if (!res.ok) {
    let error: ApiErrorBody["error"] | undefined;
    try {
      error = (JSON.parse(text) as ApiErrorBody).error;
    } catch {
      // Not from our API: a proxy's HTML error page, or an empty body.
    }
    throw new ApiError(res.status, error?.code ?? "HTTP_ERROR", error?.message ?? "The server is not responding. Please try again.", error?.details, error?.requestId);
  }
  return (text ? JSON.parse(text) : undefined) as T;
}

export const newIdempotencyKey = () => crypto.randomUUID();

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const issues = (error.details?.issues as Array<{ field: string; message: string }> | undefined) ?? [];
    return issues.length > 0 ? issues.map((i) => `${i.field}: ${i.message}`).join(" · ") : error.message;
  }
  return error instanceof Error ? error.message : "Something went wrong";
}
