import type { AuthResponse, LoginInput, PublicUser, RegisterInput } from "@ticketforge/shared";
import { create } from "zustand";
import { api, applySession, onSessionChange, refreshSession } from "./api";

interface AuthState {
  status: "loading" | "anonymous" | "authenticated";
  user: PublicUser | null;
  bootstrap: () => Promise<void>;
  login: (input: LoginInput) => Promise<PublicUser>;
  register: (input: RegisterInput) => Promise<PublicUser>;
  logout: () => Promise<void>;
  /** Re-issue the access token, e.g. after verifying the email address (new claim). */
  reload: () => Promise<void>;
}

export const useAuth = create<AuthState>((set) => {
  onSessionChange((session) => set({ user: session?.user ?? null, status: session ? "authenticated" : "anonymous" }));
  return {
    status: "loading",
    user: null,
    bootstrap: async () => {
      // The access token is gone after a reload; the httpOnly refresh cookie restores the session.
      // The readable tf_session hint says whether there is a session worth restoring at all.
      if (!document.cookie.split("; ").some((c) => c.startsWith("tf_session="))) {
        set({ status: "anonymous", user: null });
        return;
      }
      const ok = await refreshSession();
      if (!ok) set({ status: "anonymous", user: null });
    },
    login: async (input) => {
      const session = await api<AuthResponse>("/auth/login", { method: "POST", body: input });
      applySession(session);
      return session.user;
    },
    register: async (input) => {
      const session = await api<AuthResponse>("/auth/register", { method: "POST", body: input });
      applySession(session);
      return session.user;
    },
    logout: async () => {
      await api("/auth/logout", { method: "POST" }).catch(() => undefined);
      applySession(null);
    },
    reload: async () => {
      await refreshSession();
    },
  };
});
