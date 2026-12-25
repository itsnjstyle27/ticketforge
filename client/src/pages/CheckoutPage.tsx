import type { BookingDetail, CheckoutSession, HoldView, MockPaymentResult, PaymentVerifyResponse, ScheduleDetail } from "@ticketforge/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, CalendarDays, Lock, MapPin, Repeat, ShieldCheck, TimerOff } from "lucide-react";
import { type CSSProperties, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { MockCheckout } from "../components/MockCheckout";
import { Poster } from "../components/Poster";
import { Button, Notice, Skeleton, Spinner, Steps, toast } from "../components/ui";
import { ApiError, api, errorMessage, newIdempotencyKey } from "../lib/api";
import { serverNow, syncServerClock, useRemaining } from "../lib/clock";
import { formatDate, formatDuration, formatMinor, formatTime, parseSeatLabel } from "../lib/format";

/** The server's default hold length (HOLD_TTL_SECONDS). Only scales the ring; the time shown is exact. */
const HOLD_WINDOW_MS = 480_000;

interface RazorpayResponse {
  razorpay_order_id: string;
  razorpay_payment_id: string;
  razorpay_signature: string;
}

declare global {
  interface Window {
    Razorpay?: new (options: Record<string, unknown>) => { open: () => void; on: (event: string, handler: (e: { error?: { description?: string } }) => void) => void };
  }
}

function loadRazorpay(): Promise<void> {
  if (window.Razorpay) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://checkout.razorpay.com/v1/checkout.js";
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("Could not load the payment window. Check your connection."));
    document.body.appendChild(script);
  });
}

export function CheckoutPage() {
  const { holdId = "" } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  // One key per checkout intent: a retry after a dropped response replays instead of duplicating.
  const checkoutKey = useRef(newIdempotencyKey());
  const [session, setSession] = useState<CheckoutSession | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);

  const hold = useQuery({
    queryKey: ["hold", holdId],
    queryFn: async () => {
      const started = Date.now();
      const view = await api<HoldView>(`/holds/${holdId}`);
      syncServerClock(view.serverTime, started);
      return view;
    },
    retry: false,
  });
  const remaining = useRemaining(hold.data?.expiresAt);
  const expired = remaining !== null && remaining <= 0;

  const verify = async (response: RazorpayResponse) => {
    setConfirming(true);
    try {
      const result = await api<PaymentVerifyResponse>("/payments/verify", { method: "POST", body: response });
      finish(result.bookingId);
    } catch (err) {
      setConfirming(false);
      toast.error(errorMessage(err));
    }
  };

  const finish = (bookingId: string) => {
    void queryClient.invalidateQueries({ queryKey: ["bookings"] });
    void queryClient.invalidateQueries({ queryKey: ["seatmap"] }); // the cached map still shows this hold
    navigate(`/bookings/${bookingId}?new=1`, { replace: true });
  };

  /** The callback never reaches us, so watch the booking until the webhook confirms it. */
  const awaitWebhook = async (bookingId: string) => {
    setConfirming(true);
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 750));
      const booking = await api<BookingDetail>(`/bookings/${bookingId}`).catch(() => null);
      if (booking && booking.status !== "PENDING_PAYMENT") return finish(bookingId);
    }
    finish(bookingId); // the booking page keeps polling; the reconciler is the final safety net
  };

  const start = useMutation({
    mutationFn: () => api<CheckoutSession>("/bookings", { method: "POST", body: { holdId }, idempotencyKey: checkoutKey.current }),
    onSuccess: async (created) => {
      setSession(created);
      if (created.provider === "mock") {
        setSheetOpen(true);
        return;
      }
      try {
        await loadRazorpay();
        const secondsLeft = Math.max(60, Math.floor((new Date(created.holdExpiresAt).getTime() - serverNow()) / 1000));
        const checkout = new window.Razorpay!({
          key: created.keyId,
          order_id: created.gatewayOrderId,
          amount: created.totalMinor,
          currency: created.currency,
          name: "TicketForge",
          description: created.description,
          prefill: created.prefill,
          // Stop accepting payment when the hold runs out, so nobody pays for seats they no longer hold.
          timeout: secondsLeft,
          theme: { color: "#fbbf24" },
          handler: (response: RazorpayResponse) => void verify(response),
        });
        checkout.on("payment.failed", (e) => toast.error(e.error?.description ?? "Payment failed. You can try again."));
        checkout.open();
      } catch (err) {
        toast.error(errorMessage(err));
      }
    },
    onError: (err) => {
      toast.error(errorMessage(err));
      if (err instanceof ApiError && err.status === 410) void hold.refetch();
    },
  });

  const release = useMutation({
    mutationFn: () => api(`/holds/${holdId}`, { method: "DELETE" }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["seatmap"] });
      navigate(hold.data ? `/shows/${hold.data.scheduleId}` : "/", { replace: true });
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const onMockPaid = (result: MockPaymentResult, dropCallback: boolean) => {
    setSheetOpen(false);
    if (!session) return;
    if (dropCallback) return void awaitWebhook(session.bookingId);
    void verify({ razorpay_order_id: result.razorpay_order_id, razorpay_payment_id: result.razorpay_payment_id, razorpay_signature: result.razorpay_signature! });
  };

  if (hold.isPending) return <Spinner label="Loading your reservation" />;
  if (hold.isError) {
    const gone = hold.error instanceof ApiError && (hold.error.status === 410 || hold.error.status === 404);
    return (
      <div className="mx-auto max-w-lg space-y-4 py-10 text-center">
        <TimerOff className="mx-auto size-10 text-ink-400" />
        <h1 className="text-xl font-bold">{gone ? "This reservation has ended" : "Something went wrong"}</h1>
        <p className="text-sm text-ink-300">{gone ? "Holds last a few minutes. The seats have gone back on the map; pick them again if they're still free." : errorMessage(hold.error)}</p>
        <Link to="/" className="inline-block text-sm font-semibold text-brand-300 hover:underline">
          Browse events
        </Link>
      </div>
    );
  }

  const view = hold.data;
  const urgent = remaining !== null && remaining < 60_000;

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <Link to={`/shows/${view.scheduleId}`} className="inline-flex items-center gap-1.5 text-sm text-ink-300 hover:text-ink-100">
          <ArrowLeft className="size-4" /> Seat map
        </Link>
        <Steps current={1} />
      </div>

      <div className="grid gap-6 md:grid-cols-[minmax(0,1fr)_360px]">
        <section className="space-y-4">
          <h1 className="font-display text-3xl font-semibold tracking-tight">Checkout</h1>

          <div className={`card flex items-center gap-5 p-5 transition-colors ${urgent ? "border-red-500/40 bg-red-500/5" : ""}`} role="timer" aria-live="off">
            <CountdownRing remaining={remaining ?? 0} urgent={urgent} />
            <div className="min-w-0">
              <p className="font-display text-lg font-semibold">{expired ? "Your hold has expired" : urgent ? "Less than a minute left" : "Your seats are held"}</p>
              <p className="mt-0.5 text-sm text-ink-400">
                {expired ? "The seats have gone back on the map. Pick them again if they're still free." : "Nobody else can take them until the timer runs out. After that they return to the map."}
              </p>
            </div>
          </div>

          <div className="card space-y-5 p-5">
            <h2 className="font-display text-lg font-semibold">Payment</h2>
            <ul className="space-y-2.5 text-sm text-ink-300">
              <li className="flex items-start gap-2.5">
                <ShieldCheck className="mt-0.5 size-4 shrink-0 text-emerald-300" /> The amount is calculated on our server; nothing in your browser can change it.
              </li>
              <li className="flex items-start gap-2.5">
                <Lock className="mt-0.5 size-4 shrink-0 text-emerald-300" /> Card details go straight to the payment gateway, never through us.
              </li>
              <li className="flex items-start gap-2.5">
                <Repeat className="mt-0.5 size-4 shrink-0 text-emerald-300" /> A dropped connection or a double click never charges you twice.
              </li>
            </ul>
            <div className="flex flex-col gap-2 sm:flex-row-reverse">
              <Button className="flex-1 py-3.5 text-base" disabled={expired || confirming} busy={start.isPending || confirming} onClick={() => (session?.provider === "mock" ? setSheetOpen(true) : start.mutate())}>
                <Lock className="size-4" /> Pay {formatMinor(view.totalMinor)}
              </Button>
              <Button variant="ghost" busy={release.isPending} disabled={confirming} onClick={() => release.mutate()}>
                Release seats
              </Button>
            </div>
          </div>
          {confirming && <Notice tone="info" title="Confirming your payment">This takes a moment. Please keep this page open.</Notice>}
          {expired && (
            <Link to={`/shows/${view.scheduleId}`} className="block text-center text-sm font-semibold text-brand-300 hover:underline">
              Back to the seat map
            </Link>
          )}
        </section>

        <aside className="md:pt-12">
          <OrderSummary hold={view} />
        </aside>
      </div>

      {session?.provider === "mock" && <MockCheckout session={session} open={sheetOpen} onClose={() => setSheetOpen(false)} onPaid={onMockPaid} />}
    </div>
  );
}

function CountdownRing({ remaining, urgent }: { remaining: number; urgent: boolean }) {
  const r = 30;
  const circumference = 2 * Math.PI * r;
  const fraction = Math.min(1, Math.max(0, remaining / Math.max(HOLD_WINDOW_MS, remaining)));
  return (
    <div className="relative grid size-20 shrink-0 place-items-center">
      <svg viewBox="0 0 72 72" className="absolute inset-0 size-full -rotate-90" aria-hidden>
        <circle cx="36" cy="36" r={r} fill="none" stroke="currentColor" strokeWidth="6" className="text-ink-700" />
        <circle
          cx="36"
          cy="36"
          r={r}
          fill="none"
          strokeWidth="6"
          strokeLinecap="round"
          stroke="currentColor"
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - fraction)}
          className={`transition-[stroke-dashoffset] duration-300 ${urgent ? "text-red-400" : "text-brand-400"}`}
        />
      </svg>
      <span className={`font-display text-lg font-semibold tabular-nums ${urgent ? "text-red-300" : "text-ink-100"}`}>{formatDuration(remaining)}</span>
    </div>
  );
}

function OrderSummary({ hold }: { hold: HoldView }) {
  const show = useQuery({ queryKey: ["schedule", hold.scheduleId], queryFn: () => api<ScheduleDetail>(`/schedules/${hold.scheduleId}`), staleTime: 60_000 });
  return (
    <div className="ticket-notch overflow-hidden rounded-2xl border border-ink-700/80 bg-ink-850" style={{ "--notch": "144px" } as CSSProperties}>
      <div className="relative h-36">
        {show.data ? (
          <>
            <Poster seed={show.data.event.title} category={show.data.event.category} className="absolute inset-0 size-full" />
            <div className="absolute inset-0 bg-gradient-to-t from-ink-950 via-ink-950/40 to-transparent" />
            <div className="absolute inset-x-5 bottom-3">
              <p className="eyebrow text-white/70">Order summary</p>
              <p className="mt-1 line-clamp-2 font-display text-xl leading-tight font-semibold text-white">{show.data.event.title}</p>
            </div>
          </>
        ) : (
          <Skeleton className="size-full rounded-none" />
        )}
      </div>
      <div className="tear-line mx-3" />
      {show.data && (
        <div className="space-y-1.5 px-5 pt-4 text-sm text-ink-300">
          <p className="flex items-center gap-2">
            <CalendarDays className="size-4 text-ink-400" /> {formatDate(show.data.startsAt, { weekday: "short", day: "numeric", month: "long" })}, {formatTime(show.data.startsAt)}
          </p>
          <p className="flex items-center gap-2">
            <MapPin className="size-4 text-ink-400" /> {show.data.venue.name}, {show.data.venue.city}
          </p>
        </div>
      )}
      <ul className="mt-4 space-y-2 px-5">
        {hold.seats.map((seat) => {
          const { section, row, seat: number } = parseSeatLabel(seat.label);
          return (
            <li key={seat.seatId} className="flex items-center justify-between gap-3 rounded-xl bg-ink-900/70 px-3 py-2 text-sm ring-1 ring-ink-700">
              <span className="min-w-0">
                <span className="block font-semibold">{row ? `Row ${row}, seat ${number}` : seat.label}</span>
                {row && <span className="block truncate text-xs text-ink-400">{section}</span>}
              </span>
              <span className="text-ink-200 tabular-nums">{formatMinor(seat.priceMinor)}</span>
            </li>
          );
        })}
      </ul>
      <div className="mt-4 flex items-baseline justify-between border-t border-ink-700 px-5 py-4">
        <span className="text-sm text-ink-300">
          Total, {hold.seats.length} ticket{hold.seats.length === 1 ? "" : "s"}
        </span>
        <span className="font-display text-2xl font-semibold tabular-nums">{formatMinor(hold.totalMinor)}</span>
      </div>
    </div>
  );
}
