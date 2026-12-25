import type { AuthResponse } from "@ticketforge/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, api, applySession, getAccessToken, refreshSession } from "./api";

const session = { accessToken: "token", accessTokenExpiresAt: new Date(Date.now() + 900_000).toISOString(), user: { id: "1" } } as AuthResponse;
const answer = (status: number, body: string) => vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(body, { status })));

describe("the API client", () => {
  beforeEach(() => applySession(session));
  afterEach(() => {
    applySession(null); // also stops the refresh timer
    vi.unstubAllGlobals();
  });

  it("stays signed in when a refresh meets a server error, and signs out when it is refused", async () => {
    answer(503, "");
    expect(await refreshSession()).toBe(false);
    expect(getAccessToken()).toBe("token");
    answer(401, "{}");
    expect(await refreshSession()).toBe(false);
    expect(getAccessToken()).toBeNull();
  });

  it("reports a proxy's HTML error page as a readable error with its status", async () => {
    answer(502, "<html>Bad Gateway</html>");
    const error = await api("/events").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 502, message: "The server is not responding. Please try again." });
  });
});
