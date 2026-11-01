import { LogOut, ShieldCheck, Ticket } from "lucide-react";
import { useState } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router";
import { api, errorMessage } from "../lib/api";
import { useAuth } from "../lib/auth";
import { Notice, Toaster, toast } from "./ui";

function VerifyBanner() {
  const user = useAuth((s) => s.user);
  const [sent, setSent] = useState(false);
  if (!user || user.emailVerified) return null;
  const resend = async () => {
    try {
      await api("/auth/resend-verification", { method: "POST" });
      setSent(true);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };
  return (
    <div className="no-print mx-auto max-w-6xl px-4 pt-4">
      <Notice
        tone="warning"
        title="Verify your email to book seats"
        action={
          <button onClick={resend} disabled={sent} className="shrink-0 text-xs font-semibold underline underline-offset-2 disabled:no-underline disabled:opacity-60">
            {sent ? "Sent" : "Resend link"}
          </button>
        }
      >
        We sent a link to {user.email}. In local development it is printed in the worker log.
      </Notice>
    </div>
  );
}

function Logo() {
  return (
    <span className="flex items-center gap-2.5">
      <span className="grid size-8 place-items-center rounded-xl bg-gradient-to-br from-brand-300 to-brand-500 text-ink-950 shadow-[0_6px_18px_-6px_rgba(251,191,36,0.8)]">
        <Ticket className="size-4 -rotate-12" strokeWidth={2.5} />
      </span>
      <span className="font-display text-lg font-semibold tracking-tight">TicketForge</span>
    </span>
  );
}

function initials(name: string) {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]!.toUpperCase())
    .join("");
}

export function Layout() {
  const { user, status, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const link = ({ isActive }: { isActive: boolean }) =>
    `relative rounded-lg px-3 py-2 text-sm font-medium transition-colors after:absolute after:inset-x-3 after:-bottom-[15px] after:h-0.5 after:rounded-full after:transition-colors ${
      isActive ? "text-ink-100 after:bg-brand-400" : "text-ink-300 after:bg-transparent hover:text-ink-100"
    }`;

  return (
    <div className="flex min-h-dvh flex-col">
      <header className="no-print sticky top-0 z-40 border-b border-ink-800/80 bg-ink-900/80 backdrop-blur-xl">
        <div className="mx-auto flex h-16 max-w-6xl items-center gap-2 px-4">
          <Link to="/" className="mr-3 shrink-0" aria-label="TicketForge home">
            <span className="hidden sm:inline">
              <Logo />
            </span>
            <span className="grid size-8 place-items-center rounded-xl bg-gradient-to-br from-brand-300 to-brand-500 text-ink-950 sm:hidden">
              <Ticket className="size-4 -rotate-12" strokeWidth={2.5} />
            </span>
          </Link>
          <nav className="flex items-center gap-0.5">
            <NavLink to="/" end className={link}>
              Events
            </NavLink>
            {user && (
              <NavLink to="/bookings" className={link}>
                My tickets
              </NavLink>
            )}
            {user?.role === "ADMIN" && (
              <NavLink to="/admin" className={link}>
                <span className="inline-flex items-center gap-1.5">
                  <ShieldCheck className="size-4" /> Admin
                </span>
              </NavLink>
            )}
          </nav>
          <div className="ml-auto flex items-center gap-2">
            {status === "authenticated" && user ? (
              <>
                <span className="hidden items-center gap-2 rounded-full border border-ink-700 bg-ink-850 py-1 pr-3 pl-1 text-sm text-ink-200 md:inline-flex">
                  <span className="grid size-6 place-items-center rounded-full bg-gradient-to-br from-violet-500 to-fuchsia-500 text-[10px] font-bold text-white">{initials(user.fullName)}</span>
                  {user.fullName}
                </span>
                <button
                  onClick={async () => {
                    await logout();
                    navigate("/");
                  }}
                  className="rounded-lg p-2 text-ink-300 hover:bg-ink-800 hover:text-ink-100"
                  aria-label="Sign out"
                  title="Sign out"
                >
                  <LogOut className="size-4" />
                </button>
              </>
            ) : status === "anonymous" ? (
              <>
                <Link to="/login" state={{ from: location.pathname }} className="rounded-lg px-3 py-2 text-sm font-medium text-ink-200 hover:text-ink-100">
                  Sign in
                </Link>
                <Link to="/register" className="rounded-xl bg-gradient-to-b from-brand-300 to-brand-400 px-3.5 py-2 text-sm font-semibold text-ink-950 shadow-[0_6px_18px_-8px_rgba(251,191,36,0.8)] hover:from-brand-200 hover:to-brand-300">
                  Create account
                </Link>
              </>
            ) : null}
          </div>
        </div>
      </header>
      <VerifyBanner />
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:py-8">
        <Outlet />
      </main>
      <footer className="no-print mt-12 border-t border-ink-800/80 bg-ink-950/40">
        <div className="mx-auto grid max-w-6xl gap-8 px-4 py-10 text-sm sm:grid-cols-[1.6fr_1fr_1fr]">
          <div className="space-y-3">
            <Logo />
            <p className="max-w-xs text-ink-400">Every seat sold exactly once. Live seat maps, private holds while you pay, and signed tickets that admit once.</p>
          </div>
          <div>
            <p className="eyebrow mb-3">Explore</p>
            <ul className="space-y-2 text-ink-300">
              <li>
                <Link to="/" className="hover:text-ink-100">
                  All events
                </Link>
              </li>
              <li>
                <Link to={user ? "/bookings" : "/login"} className="hover:text-ink-100">
                  My tickets
                </Link>
              </li>
              {!user && (
                <li>
                  <Link to="/register" className="hover:text-ink-100">
                    Create an account
                  </Link>
                </li>
              )}
            </ul>
          </div>
          <div>
            <p className="eyebrow mb-3">Good to know</p>
            <ul className="space-y-2 text-ink-400">
              <li>Prices in INR, taxes included</li>
              <li>All times in IST</li>
              <li>Up to 8 seats per order</li>
            </ul>
          </div>
        </div>
      </footer>
      <Toaster />
    </div>
  );
}
