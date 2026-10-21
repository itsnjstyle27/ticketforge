import { LogOut, ShieldCheck, Ticket, UserRound } from "lucide-react";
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

export function Layout() {
  const { user, status, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const link = ({ isActive }: { isActive: boolean }) => `rounded-lg px-3 py-2 text-sm font-medium transition-colors ${isActive ? "bg-ink-800 text-ink-100" : "text-ink-300 hover:text-ink-100"}`;

  return (
    <div className="flex min-h-dvh flex-col">
      <header className="no-print sticky top-0 z-40 border-b border-ink-800 bg-ink-900/85 backdrop-blur-md">
        <div className="mx-auto flex h-16 max-w-6xl items-center gap-2 px-4">
          <Link to="/" className="mr-2 flex items-center gap-2 font-bold tracking-tight">
            <span className="grid size-8 place-items-center rounded-lg bg-brand-400 text-ink-950">
              <Ticket className="size-4" strokeWidth={2.5} />
            </span>
            <span className="hidden sm:inline">TicketForge</span>
          </Link>
          <nav className="flex items-center gap-1">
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
                <span className="hidden items-center gap-1.5 text-sm text-ink-300 md:inline-flex">
                  <UserRound className="size-4" /> {user.fullName}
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
                <Link to="/register" className="rounded-lg bg-brand-400 px-3 py-2 text-sm font-semibold text-ink-950 hover:bg-brand-300">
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
      <footer className="no-print border-t border-ink-800 py-6 text-center text-xs text-ink-400">
        TicketForge · every seat sold exactly once · prices in INR, times in IST
      </footer>
      <Toaster />
    </div>
  );
}
