import { AlertTriangle, CheckCircle2, Info, Loader2, X } from "lucide-react";
import { type ButtonHTMLAttributes, type CSSProperties, type ReactNode, useEffect } from "react";
import { create } from "zustand";

type Variant = "primary" | "secondary" | "ghost" | "danger";

const variants: Record<Variant, string> = {
  primary:
    "bg-gradient-to-b from-brand-300 to-brand-400 text-ink-950 shadow-[0_8px_24px_-10px_rgba(251,191,36,0.7),inset_0_1px_0_rgba(255,255,255,0.35)] hover:from-brand-200 hover:to-brand-300 disabled:from-ink-600 disabled:to-ink-600 disabled:text-ink-400 disabled:shadow-none",
  secondary: "border border-ink-600 bg-ink-800/80 text-ink-100 hover:border-ink-500 hover:bg-ink-700 disabled:opacity-50",
  ghost: "text-ink-200 hover:bg-ink-800 hover:text-ink-100 disabled:opacity-50",
  danger: "border border-red-500/40 bg-red-500/10 text-red-300 hover:bg-red-500/20 disabled:opacity-50",
};

export function Button({
  variant = "primary",
  busy = false,
  className = "",
  children,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; busy?: boolean }) {
  return (
    <button
      {...props}
      disabled={props.disabled || busy}
      className={`inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold transition-all active:translate-y-px disabled:cursor-not-allowed disabled:active:translate-y-0 ${variants[variant]} ${className}`}
    >
      {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
      {children}
    </button>
  );
}

const tones = {
  neutral: "bg-ink-700/80 text-ink-200 ring-ink-600",
  success: "bg-emerald-500/10 text-emerald-300 ring-emerald-400/25",
  warning: "bg-amber-500/10 text-amber-300 ring-amber-400/25",
  danger: "bg-red-500/10 text-red-300 ring-red-400/25",
  info: "bg-sky-500/10 text-sky-300 ring-sky-400/25",
  brand: "bg-brand-400/10 text-brand-300 ring-brand-400/25",
};

export function Badge({ tone = "neutral", children, className = "" }: { tone?: keyof typeof tones; children: ReactNode; className?: string }) {
  return <span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1 ring-inset ${tones[tone]} ${className}`}>{children}</span>;
}

export function Spinner({ label = "Loading" }: { label?: string }) {
  return (
    <div role="status" className="flex items-center justify-center gap-2 py-16 text-sm text-ink-300">
      <Loader2 className="size-5 animate-spin" aria-hidden />
      {label}
    </div>
  );
}

export function Notice({ tone = "info", title, children, action }: { tone?: "info" | "warning" | "danger" | "success"; title?: string; children?: ReactNode; action?: ReactNode }) {
  const Icon = tone === "success" ? CheckCircle2 : tone === "info" ? Info : AlertTriangle;
  const color = {
    info: "border-sky-500/30 bg-sky-500/10 text-sky-200",
    warning: "border-amber-500/30 bg-amber-500/10 text-amber-100",
    danger: "border-red-500/30 bg-red-500/10 text-red-200",
    success: "border-emerald-500/30 bg-emerald-500/10 text-emerald-200",
  }[tone];
  return (
    <div role={tone === "danger" ? "alert" : "status"} className={`flex items-start gap-3 rounded-xl border px-4 py-3 text-sm ${color}`}>
      <Icon className="mt-0.5 size-4 shrink-0" aria-hidden />
      <div className="min-w-0 flex-1">
        {title && <p className="font-semibold">{title}</p>}
        {children && <div className="opacity-90">{children}</div>}
      </div>
      {action}
    </div>
  );
}

export function Stat({ label, value, hint, tone, icon }: { label: string; value: ReactNode; hint?: ReactNode; tone?: "good" | "bad"; icon?: ReactNode }) {
  return (
    <div className="card relative overflow-hidden p-4">
      <div className="flex items-start justify-between gap-3">
        <p className="eyebrow">{label}</p>
        {icon && <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-ink-800 text-ink-300 ring-1 ring-ink-700 [&>svg]:size-4">{icon}</span>}
      </div>
      <p className={`mt-1 font-display text-2xl font-semibold tabular-nums ${tone === "bad" ? "text-red-300" : tone === "good" ? "text-emerald-300" : "text-ink-100"}`}>{value}</p>
      {hint && <p className="mt-1 text-xs text-ink-400">{hint}</p>}
    </div>
  );
}

export function Skeleton({ className = "", style }: { className?: string; style?: CSSProperties }) {
  return <div className={`skeleton ${className}`} style={style} aria-hidden />;
}

export function Modal({ open, onClose, title, children, wide = false }: { open: boolean; onClose: () => void; title: string; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex animate-[rise_0.2s_ease-out] items-end justify-center bg-black/70 p-4 backdrop-blur-sm sm:items-center" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label={title} className={`card w-full ${wide ? "max-w-2xl" : "max-w-md"} max-h-[90dvh] overflow-y-auto p-6 shadow-2xl shadow-black/50`}>
        <div className="mb-4 flex items-center justify-between gap-4">
          <h2 className="font-display text-xl font-semibold">{title}</h2>
          <button onClick={onClose} className="rounded-lg p-1 text-ink-400 hover:bg-ink-700 hover:text-ink-100" aria-label="Close">
            <X className="size-5" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

// ---- Toasts ----------------------------------------------------------------------------------

interface Toast {
  id: number;
  tone: "info" | "success" | "warning" | "danger";
  message: string;
}

const useToasts = create<{ toasts: Toast[]; push: (tone: Toast["tone"], message: string) => void; dismiss: (id: number) => void }>((set) => ({
  toasts: [],
  push: (tone, message) => {
    const id = Date.now() + Math.random();
    set((s) => ({ toasts: [...s.toasts.slice(-3), { id, tone, message }] }));
    setTimeout(() => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), 5000);
  },
  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));

export const toast = {
  info: (m: string) => useToasts.getState().push("info", m),
  success: (m: string) => useToasts.getState().push("success", m),
  warning: (m: string) => useToasts.getState().push("warning", m),
  error: (m: string) => useToasts.getState().push("danger", m),
};

export function Toaster() {
  const { toasts, dismiss } = useToasts();
  return (
    <div aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-4 z-[60] flex flex-col items-center gap-2 px-4">
      {toasts.map((t) => (
        <div key={t.id} className="pointer-events-auto w-full max-w-md shadow-xl shadow-black/40">
          <Notice tone={t.tone} action={<button onClick={() => dismiss(t.id)} aria-label="Dismiss" className="opacity-60 hover:opacity-100"><X className="size-4" /></button>}>
            {t.message}
          </Notice>
        </div>
      ))}
    </div>
  );
}

export function EmptyState({ icon, title, children }: { icon: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="card flex flex-col items-center gap-3 border-dashed px-6 py-16 text-center">
      <div className="grid size-14 place-items-center rounded-2xl bg-gradient-to-b from-ink-700 to-ink-800 text-ink-200 ring-1 ring-ink-600">{icon}</div>
      <p className="font-display text-lg font-semibold">{title}</p>
      {children && <div className="max-w-sm text-sm text-ink-300">{children}</div>}
    </div>
  );
}

/** Purchase progress: seats, payment, tickets. `current` is the zero-based active step. */
export function Steps({ current }: { current: 0 | 1 | 2 | 3 }) {
  const steps = ["Seats", "Payment", "Tickets"];
  return (
    <ol className="flex items-center gap-2 text-xs font-medium sm:gap-3" aria-label="Checkout progress">
      {steps.map((label, i) => {
        const done = i < current;
        const active = i === current;
        return (
          <li key={label} className="flex items-center gap-2 sm:gap-3" aria-current={active ? "step" : undefined}>
            <span className={`inline-flex items-center gap-2 ${active ? "text-ink-100" : done ? "text-ink-300" : "text-ink-500"}`}>
              <span
                className={`grid size-6 place-items-center rounded-full text-[11px] font-bold ring-1 ${
                  done ? "bg-emerald-500/15 text-emerald-300 ring-emerald-400/30" : active ? "bg-brand-400 text-ink-950 ring-brand-400" : "bg-ink-800 text-ink-400 ring-ink-600"
                }`}
              >
                {done ? <CheckCircle2 className="size-3.5" /> : i + 1}
              </span>
              {label}
            </span>
            {i < steps.length - 1 && <span className={`h-px w-6 sm:w-12 ${done ? "bg-emerald-400/40" : "bg-ink-700"}`} aria-hidden />}
          </li>
        );
      })}
    </ol>
  );
}
