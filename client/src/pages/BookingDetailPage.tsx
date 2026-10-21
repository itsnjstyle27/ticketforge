import type { BookingDetail, CancelResult } from "@ticketforge/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, CalendarDays, CheckCircle2, MapPin, Printer } from "lucide-react";
import { useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { BookingStatusBadge } from "../components/BookingStatus";
import { QrCode } from "../components/QrCode";
import { Button, Modal, Notice, Spinner, toast } from "../components/ui";
import { api, errorMessage, newIdempotencyKey } from "../lib/api";
import { formatDateTime, formatMinor, titleCase } from "../lib/format";

export function BookingDetailPage() {
  const { bookingId = "" } = useParams();
  const [params] = useSearchParams();
  const queryClient = useQueryClient();
  const [confirmCancel, setConfirmCancel] = useState(false);
  const cancelKey = useRef(newIdempotencyKey());

  const booking = useQuery({
    queryKey: ["booking", bookingId],
    queryFn: () => api<BookingDetail>(`/bookings/${bookingId}`),
    // While a payment is still settling (webhook in flight) or a refund is pending, keep looking.
    refetchInterval: (q) => (q.state.data?.status === "PENDING_PAYMENT" || q.state.data?.refunds.some((r) => r.status === "PENDING") ? 2000 : false),
  });

  const cancel = useMutation({
    mutationFn: () => api<CancelResult>(`/bookings/${bookingId}/cancel`, { method: "POST", idempotencyKey: cancelKey.current }),
    onSuccess: (result) => {
      setConfirmCancel(false);
      toast.success(`Cancelled. ${formatMinor(result.refundMinor)} will be refunded.`);
      void queryClient.invalidateQueries({ queryKey: ["booking", bookingId] });
      void queryClient.invalidateQueries({ queryKey: ["bookings"] });
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  if (booking.isPending) return <Spinner label="Loading booking" />;
  if (booking.isError) return <Notice tone="danger">{errorMessage(booking.error)}</Notice>;
  const b = booking.data;
  const quote = b.refundQuote;

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <Link to="/bookings" className="no-print inline-flex items-center gap-1.5 text-sm text-ink-300 hover:text-ink-100">
        <ArrowLeft className="size-4" /> My tickets
      </Link>

      {params.get("new") && b.status === "CONFIRMED" && (
        <div className="no-print">
          <Notice tone="success" title="You're going!">
            Your tickets are below. A confirmation email is on its way.
          </Notice>
        </div>
      )}
      {b.status === "PENDING_PAYMENT" && (
        <Notice tone="warning" title="Confirming your payment">
          If you paid, this updates automatically within a few seconds. Nothing is charged twice.
        </Notice>
      )}
      {b.status === "FAILED" && b.refunds.length > 0 && (
        <Notice tone="danger" title="These seats could not be confirmed">
          Your payment arrived after the seats were released. A full refund has been issued.
        </Notice>
      )}

      <header className="card space-y-3 p-5 sm:p-6">
        <div className="flex flex-wrap items-center gap-2">
          <BookingStatusBadge status={b.status} />
          <span className="font-mono text-xs text-ink-400">{b.reference}</span>
        </div>
        <h1 className="text-2xl font-bold tracking-tight">{b.eventTitle}</h1>
        <div className="flex flex-wrap gap-x-5 gap-y-1.5 text-sm text-ink-300">
          <span className="inline-flex items-center gap-1.5">
            <CalendarDays className="size-4" /> {formatDateTime(b.startsAt)}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <MapPin className="size-4" /> {b.venue}, {b.city}
          </span>
        </div>
        <div className="flex items-center justify-between border-t border-ink-700 pt-3 text-sm">
          <span className="text-ink-300">
            {b.items.length} seat{b.items.length === 1 ? "" : "s"} · {b.items.map((i) => i.seatLabel).join(", ")}
          </span>
          <span className="font-semibold tabular-nums">{formatMinor(b.totalMinor)}</span>
        </div>
      </header>

      {b.tickets.length > 0 && (
        <section className="space-y-3">
          <div className="no-print flex items-center justify-between">
            <h2 className="font-semibold">Tickets</h2>
            {b.status === "CONFIRMED" && (
              <Button variant="secondary" className="px-3 py-1.5 text-xs" onClick={() => window.print()}>
                <Printer className="size-3.5" /> Print
              </Button>
            )}
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            {b.tickets.map((t) => (
              <article key={t.id} className="print-ticket ticket-edge flex items-center gap-4 rounded-2xl border border-ink-700 bg-ink-800 p-4">
                {t.qrPayload ? (
                  <QrCode value={t.qrPayload} size={112} label={`Ticket QR code for seat ${t.seatLabel}`} />
                ) : (
                  <div className="grid size-[112px] place-items-center rounded-lg border border-dashed border-ink-600 text-xs text-ink-400">{t.voidedAt ? "Void" : "Not valid"}</div>
                )}
                <div className="min-w-0 space-y-1">
                  <p className="text-xs tracking-wide text-ink-400 uppercase">Seat</p>
                  <p className="text-xl font-bold">{t.seatLabel}</p>
                  <p className="text-xs text-ink-400">{b.reference}</p>
                  {t.scannedAt && (
                    <p className="inline-flex items-center gap-1 text-xs text-emerald-300">
                      <CheckCircle2 className="size-3" /> Admitted
                    </p>
                  )}
                </div>
              </article>
            ))}
          </div>
          <p className="no-print text-xs text-ink-400">Each code admits one person once. Screenshots work, but only the first scan gets in.</p>
        </section>
      )}

      {b.refunds.length > 0 && (
        <section className="card p-5">
          <h2 className="mb-3 font-semibold">Refunds</h2>
          <ul className="space-y-2 text-sm">
            {b.refunds.map((r, i) => (
              <li key={i} className="flex items-center justify-between">
                <span className="text-ink-300">{titleCase(r.reason.split(":")[0]!.replaceAll("_", " "))}</span>
                <span className="flex items-center gap-2">
                  <span className="tabular-nums">{formatMinor(r.amountMinor)}</span>
                  <span className={`text-xs ${r.status === "PROCESSED" ? "text-emerald-300" : r.status === "FAILED" ? "text-red-300" : "text-amber-300"}`}>{titleCase(r.status)}</span>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {quote && (
        <section className="no-print card flex flex-col gap-3 p-5 sm:flex-row sm:items-center">
          <div className="flex-1 text-sm">
            <p className="font-semibold">Cancel this booking</p>
            <p className="text-ink-300">{quote.allowed ? `${quote.reason}: ${formatMinor(quote.refundMinor)} back to your card.` : quote.reason}</p>
          </div>
          <Button variant="danger" disabled={!quote.allowed} onClick={() => setConfirmCancel(true)}>
            Cancel booking
          </Button>
        </section>
      )}

      <Modal open={confirmCancel} onClose={() => setConfirmCancel(false)} title="Cancel this booking?">
        <div className="space-y-4 text-sm">
          <p className="text-ink-300">
            Your {b.items.length} seat{b.items.length === 1 ? "" : "s"} go back on sale immediately and your tickets stop working. You'll get{" "}
            <span className="font-semibold text-ink-100">{formatMinor(quote?.refundMinor ?? 0)}</span> back
            {quote && quote.feeMinor > 0 ? ` (${formatMinor(quote.feeMinor)} cancellation fee)` : ""}.
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setConfirmCancel(false)}>
              Keep tickets
            </Button>
            <Button variant="danger" busy={cancel.isPending} onClick={() => cancel.mutate()}>
              Cancel and refund
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
