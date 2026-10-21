import type { BookingDetail, CheckoutSession, HoldView, MockPaymentResult, PaymentVerifyResponse } from "@ticketforge/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock, Lock, ShieldCheck, TimerOff } from "lucide-react";
import { useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { MockCheckout } from "../components/MockCheckout";
import { Button, Notice, Spinner, toast } from "../components/ui";
import { ApiError, api, errorMessage, newIdempotencyKey } from "../lib/api";
import { syncServerClock, useRemaining } from "../lib/clock";
import { formatDuration, formatMinor } from "../lib/format";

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
        const secondsLeft = Math.max(60, Math.floor((new Date(created.holdExpiresAt).getTime() - Date.now()) / 1000));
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
    onSuccess: () => navigate(hold.data ? `/shows/${hold.data.scheduleId}` : "/", { replace: true }),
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
    <div className="mx-auto grid max-w-4xl gap-6 md:grid-cols-[1fr_320px]">
      <section className="space-y-4">
        <h1 className="text-2xl font-bold tracking-tight">Checkout</h1>
        <div className={`card flex items-center gap-3 p-4 ${urgent ? "border-red-500/40" : ""}`} role="timer" aria-live="off">
          <Clock className={`size-5 ${urgent ? "text-red-300" : "text-brand-300"}`} />
          <div className="flex-1">
            <p className="text-sm font-semibold">{expired ? "Your hold has expired" : `Seats held for ${formatDuration(remaining ?? 0)}`}</p>
            <p className="text-xs text-ink-400">Nobody else can take them until then. After that they return to the map.</p>
          </div>
        </div>
        <div className="card divide-y divide-ink-700">
          {view.seats.map((seat) => (
            <div key={seat.seatId} className="flex items-center justify-between px-4 py-3 text-sm">
              <span className="font-medium">{seat.label}</span>
              <span className="tabular-nums text-ink-300">{formatMinor(seat.priceMinor)}</span>
            </div>
          ))}
          <div className="flex items-center justify-between px-4 py-3">
            <span className="text-sm text-ink-300">Total</span>
            <span className="text-xl font-bold tabular-nums">{formatMinor(view.totalMinor)}</span>
          </div>
        </div>
        {confirming && <Notice tone="info" title="Confirming your payment">This takes a moment. Please keep this page open.</Notice>}
      </section>

      <aside className="space-y-3 md:pt-12">
        <div className="card space-y-4 p-5">
          <p className="flex items-center gap-2 text-sm text-ink-300">
            <ShieldCheck className="size-4 text-emerald-300" /> The amount is calculated on our server; nothing in your browser can change it.
          </p>
          <Button className="w-full py-3" disabled={expired || confirming} busy={start.isPending || confirming} onClick={() => (session?.provider === "mock" ? setSheetOpen(true) : start.mutate())}>
            <Lock className="size-4" /> Pay {formatMinor(view.totalMinor)}
          </Button>
          <Button variant="ghost" className="w-full" busy={release.isPending} disabled={confirming} onClick={() => release.mutate()}>
            Release seats
          </Button>
        </div>
        {expired && (
          <Link to={`/shows/${view.scheduleId}`} className="block text-center text-sm font-semibold text-brand-300 hover:underline">
            Back to the seat map
          </Link>
        )}
      </aside>

      {session?.provider === "mock" && <MockCheckout session={session} open={sheetOpen} onClose={() => setSheetOpen(false)} onPaid={onMockPaid} />}
    </div>
  );
}
