import type { CheckoutSession, MockPaymentResult } from "@ticketforge/shared";
import { CreditCard, Lock } from "lucide-react";
import { useState } from "react";
import { api, errorMessage } from "../lib/api";
import { formatMinor } from "../lib/format";
import { Button, Modal, Notice } from "./ui";

interface Props {
  session: CheckoutSession;
  open: boolean;
  onClose: () => void;
  /** Called with the gateway's response; `dropCallback` means "pretend the browser died after paying". */
  onPaid: (result: MockPaymentResult, dropCallback: boolean) => void;
}

/**
 * Stand-in for the gateway's payment sheet (Razorpay Checkout in production). It runs the same
 * contract: the gateway returns a payment id and an HMAC signature to the browser, then delivers a
 * signed webhook to the server on its own. No card data is collected or sent anywhere.
 */
export function MockCheckout({ session, open, onClose, onPaid }: Props) {
  const [busy, setBusy] = useState<"success" | "failure" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dropCallback, setDropCallback] = useState(false);

  const pay = async (outcome: "success" | "failure") => {
    setBusy(outcome);
    setError(null);
    try {
      const result = await api<MockPaymentResult>(`/mock-gateway/orders/${session.gatewayOrderId}/pay`, { method: "POST", body: { outcome } });
      if (result.outcome === "failure") {
        setError(result.errorDescription ?? "Payment declined. Try again.");
        return;
      }
      onPaid(result, dropCallback);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal open={open} onClose={() => !busy && onClose()} title="Test payment">
      <div className="space-y-4">
        <div className="rounded-2xl bg-gradient-to-br from-violet-600/50 via-ink-800 to-ink-850 p-5 shadow-xl shadow-black/40 ring-1 ring-white/10">
          <div className="flex items-center justify-between text-xs text-ink-400">
            <span>TicketForge · {session.reference}</span>
            <CreditCard className="size-4" />
          </div>
          <p className="mt-3 text-3xl font-bold tabular-nums">{formatMinor(session.totalMinor)}</p>
          <p className="mt-1 truncate text-sm text-ink-300">{session.description}</p>
          <p className="mt-4 font-mono text-sm tracking-widest text-ink-300">•••• •••• •••• 4242 · TEST</p>
        </div>
        <Notice tone="info">This is the local mock gateway. It signs the payment exactly like Razorpay and sends its webhook a moment later.</Notice>
        <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-ink-700 p-3 text-sm">
          <input type="checkbox" checked={dropCallback} onChange={(e) => setDropCallback(e.target.checked)} className="mt-0.5 size-4 accent-amber-400" />
          <span>
            <span className="font-medium">Simulate a lost browser callback</span>
            <span className="block text-xs text-ink-400">Close the tab after paying: the gateway's webhook (or the reconciler) still confirms the booking.</span>
          </span>
        </label>
        {error && <Notice tone="danger">{error}</Notice>}
        <div className="grid grid-cols-2 gap-3">
          <Button variant="secondary" busy={busy === "failure"} disabled={busy !== null} onClick={() => void pay("failure")}>
            Decline card
          </Button>
          <Button busy={busy === "success"} disabled={busy !== null} onClick={() => void pay("success")}>
            <Lock className="size-4" /> Pay {formatMinor(session.totalMinor)}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
