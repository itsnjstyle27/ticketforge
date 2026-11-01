import { loginSchema, registerSchema } from "@ticketforge/shared";
import { CheckCircle2, Loader2, XCircle } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { Poster } from "../components/Poster";
import { Button, Notice } from "../components/ui";
import { api, errorMessage } from "../lib/api";
import { useAuth } from "../lib/auth";

const showcase = [
  { seed: "Neon Skyline: The Arena Tour", category: "music", className: "left-[8%] top-[10%] w-44 -rotate-6" },
  { seed: "Kaagaz Ki Kashti", category: "theatre", className: "right-[8%] top-[4%] w-40 rotate-6" },
  { seed: "Late Night Stand-Up", category: "comedy", className: "left-[30%] top-[30%] w-48 rotate-2" },
];

function AuthCard({ title, subtitle, children }: { title: string; subtitle: string; children: React.ReactNode }) {
  return (
    <div className="mx-auto grid max-w-5xl gap-8 py-4 sm:py-8 lg:grid-cols-2 lg:items-stretch">
      <aside className="relative isolate hidden min-h-[560px] overflow-hidden rounded-[2rem] border border-ink-700/80 bg-ink-850 lg:block" aria-hidden>
        <div className="absolute inset-0 -z-10 bg-[radial-gradient(ellipse_at_top,rgba(251,191,36,0.16),transparent_60%)]" />
        {showcase.map((p) => (
          <div key={p.seed} className={`absolute aspect-[3/4] overflow-hidden rounded-2xl border border-white/10 shadow-2xl shadow-black/60 ${p.className}`}>
            <Poster seed={p.seed} category={p.category} className="size-full" />
          </div>
        ))}
        <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-ink-950 via-ink-950/90 to-transparent p-8 pt-24">
          <p className="font-display text-3xl leading-tight font-semibold">
            The seat you see is the seat <span className="text-gradient">you get.</span>
          </p>
          <ul className="mt-4 space-y-2 text-sm text-ink-300">
            {["A live map that updates as people buy", "Seats held for you alone while you pay", "Signed tickets that admit once"].map((line) => (
              <li key={line} className="flex items-center gap-2">
                <CheckCircle2 className="size-4 text-brand-300" /> {line}
              </li>
            ))}
          </ul>
        </div>
      </aside>
      <div className="card self-center p-6 sm:p-10">
        <h1 className="font-display text-3xl font-semibold tracking-tight">{title}</h1>
        <p className="mt-1.5 mb-7 text-sm text-ink-300">{subtitle}</p>
        {children}
      </div>
    </div>
  );
}

function Field({ label, error, ...props }: React.InputHTMLAttributes<HTMLInputElement> & { label: string; error?: string }) {
  return (
    <label className="block">
      <span className="label">{label}</span>
      <input {...props} className="input" aria-invalid={Boolean(error)} />
      {error && <span className="mt-1 block text-xs text-red-300">{error}</span>}
    </label>
  );
}

function fieldErrors(issues: Array<{ path: PropertyKey[]; message: string }>) {
  return Object.fromEntries(issues.map((i) => [String(i.path[0]), i.message]));
}

export function LoginPage() {
  const login = useAuth((s) => s.login);
  const navigate = useNavigate();
  const location = useLocation();
  const from = (location.state as { from?: string } | null)?.from ?? "/";
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = Object.fromEntries(new FormData(event.currentTarget));
    const parsed = loginSchema.safeParse(form);
    if (!parsed.success) return setErrors(fieldErrors(parsed.error.issues));
    setErrors({});
    setFailure(null);
    setBusy(true);
    try {
      await login(parsed.data);
      navigate(from, { replace: true });
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthCard title="Welcome back" subtitle="Sign in to hold seats and see your tickets.">
      <form onSubmit={submit} className="space-y-4" noValidate>
        {failure && <Notice tone="danger">{failure}</Notice>}
        <Field label="Email" name="email" type="email" autoComplete="email" error={errors.email} required />
        <Field label="Password" name="password" type="password" autoComplete="current-password" error={errors.password} required />
        <Button type="submit" className="w-full py-3" busy={busy}>
          Sign in
        </Button>
        <p className="text-center text-sm text-ink-300">
          New here?{" "}
          <Link to="/register" state={{ from }} className="font-semibold text-brand-300 hover:underline">
            Create an account
          </Link>
        </p>
      </form>
    </AuthCard>
  );
}

export function RegisterPage() {
  const register = useAuth((s) => s.register);
  const navigate = useNavigate();
  const location = useLocation();
  const from = (location.state as { from?: string } | null)?.from ?? "/";
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsed = registerSchema.safeParse(Object.fromEntries(new FormData(event.currentTarget)));
    if (!parsed.success) return setErrors(fieldErrors(parsed.error.issues));
    setErrors({});
    setFailure(null);
    setBusy(true);
    try {
      await register(parsed.data);
      navigate(from, { replace: true });
    } catch (err) {
      setFailure(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthCard title="Create your account" subtitle="One account for every show. We'll send a link to confirm your email.">
      <form onSubmit={submit} className="space-y-4" noValidate>
        {failure && <Notice tone="danger">{failure}</Notice>}
        <Field label="Full name" name="fullName" autoComplete="name" error={errors.fullName} required />
        <Field label="Email" name="email" type="email" autoComplete="email" error={errors.email} required />
        <Field label="Password" name="password" type="password" autoComplete="new-password" minLength={12} error={errors.password} placeholder="At least 12 characters" required />
        <Button type="submit" className="w-full py-3" busy={busy}>
          Create account
        </Button>
        <p className="text-center text-sm text-ink-300">
          Already have one?{" "}
          <Link to="/login" state={{ from }} className="font-semibold text-brand-300 hover:underline">
            Sign in
          </Link>
        </p>
      </form>
    </AuthCard>
  );
}

export function VerifyEmailPage() {
  const [params] = useSearchParams();
  const token = params.get("token");
  const reload = useAuth((s) => s.reload);
  const [state, setState] = useState<{ status: "working" | "done" | "failed"; message?: string }>(() =>
    token ? { status: "working" } : { status: "failed", message: "This link is missing its token." },
  );
  const ran = useRef(false);

  useEffect(() => {
    if (!token || ran.current) return; // StrictMode runs effects twice in development
    ran.current = true;
    api<{ verified: boolean; email: string }>("/auth/verify-email", { method: "POST", body: { token } })
      .then(async (r) => {
        setState({ status: "done", message: r.email });
        await reload(); // pick up the verified claim in a fresh access token
      })
      .catch((err) => setState({ status: "failed", message: errorMessage(err) }));
  }, [token, reload]);

  return (
    <div className="card mx-auto mt-6 max-w-md px-6 py-12 text-center sm:mt-12">
      {state.status === "working" && <Loader2 className="mx-auto size-10 animate-spin text-ink-400" />}
      {state.status === "done" && (
        <>
          <CheckCircle2 className="mx-auto size-12 text-emerald-300" />
          <h1 className="mt-4 font-display text-2xl font-semibold">Email verified</h1>
          <p className="mt-2 text-sm text-ink-300">{state.message} is confirmed. You can book seats now.</p>
        </>
      )}
      {state.status === "failed" && (
        <>
          <XCircle className="mx-auto size-12 text-red-300" />
          <h1 className="mt-4 font-display text-2xl font-semibold">That link didn't work</h1>
          <p className="mt-2 text-sm text-ink-300">{state.message}</p>
        </>
      )}
      <Link to="/" className="mt-6 inline-block text-sm font-semibold text-brand-300 hover:underline">
        Browse events
      </Link>
    </div>
  );
}
