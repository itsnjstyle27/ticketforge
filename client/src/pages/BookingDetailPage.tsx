import type { BookingDetail, CancelResult, ScheduleDetail, TicketView } from "@ticketforge/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, CalendarDays, CheckCircle2, Clock, MapPin, PartyPopper, Printer } from "lucide-react";
import { type CSSProperties, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { Barcode } from "../components/Barcode";
import { BookingStatusBadge } from "../components/BookingStatus";
import { Poster } from "../components/Poster";
import { QrCode } from "../components/QrCode";
import { Button, Modal, Notice, Skeleton, Spinner, Steps, toast } from "../components/ui";
import { api, errorMessage, newIdempotencyKey } from "../lib/api";
import { formatDate, formatDateTime, formatMinor, formatTime, parseSeatLabel, titleCase } from "../lib/format";

/** Width of the ticket stub that holds the QR code (sm:w-[188px]); the tear notches sit on its edge. */
const STUB_WIDTH = 188;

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
  // Category and venue address come from the show; the booking API keeps to what was bought.
  const scheduleId = booking.data?.scheduleId;
  const show = useQuery({
    queryKey: ["schedule", scheduleId],
    queryFn: () => api<ScheduleDetail>(`/schedules/${scheduleId}`),
    enabled: Boolean(scheduleId),
    staleTime: 60_000,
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
  const category = show.data?.event.category ?? "music";
  const isNew = Boolean(params.get("new")) && b.status === "CONFIRMED";

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <div className="no-print flex flex-wrap items-center justify-between gap-4">
        <Link to="/bookings" className="inline-flex items-center gap-1.5 text-sm text-ink-300 hover:text-ink-100">
          <ArrowLeft className="size-4" /> My tickets
        </Link>
        {isNew && <Steps current={3} />}
      </div>

      {isNew && (
        <div className="no-print flex animate-rise items-center gap-4 rounded-2xl border border-emerald-400/25 bg-gradient-to-r from-emerald-500/15 via-emerald-500/5 to-transparent p-5">
          <span className="grid size-12 shrink-0 place-items-center rounded-2xl bg-emerald-400/15 text-emerald-300 ring-1 ring-emerald-400/30">
            <PartyPopper className="size-6" />
          </span>
          <div>
            <p className="font-display text-xl font-semibold">You're going!</p>
            <p className="text-sm text-ink-300">Your tickets are below. A confirmation email is on its way.</p>
          </div>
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

      <header className="no-print card overflow-hidden">
        <div className="relative h-40 sm:h-48">
          {show.data ? <Poster seed={b.eventTitle} category={category} className="absolute inset-0 size-full" /> : <Skeleton className="absolute inset-0 rounded-none" />}
          <div className="absolute inset-0 bg-gradient-to-t from-ink-850 via-ink-850/40 to-transparent" />
          <div className="absolute inset-x-5 bottom-4 sm:inset-x-6">
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <BookingStatusBadge status={b.status} />
              <span className="rounded-full bg-black/40 px-2.5 py-0.5 font-mono text-xs text-white/80 ring-1 ring-white/10 backdrop-blur">{b.reference}</span>
            </div>
            <h1 className="font-display text-2xl leading-tight font-semibold text-balance text-white sm:text-4xl">{b.eventTitle}</h1>
          </div>
        </div>
        <div className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
          <div className="flex flex-wrap gap-x-5 gap-y-1.5 text-sm text-ink-300">
            <span className="inline-flex items-center gap-1.5">
              <CalendarDays className="size-4 text-ink-400" /> {formatDateTime(b.startsAt)}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <MapPin className="size-4 text-ink-400" /> {b.venue}, {b.city}
            </span>
          </div>
          <p className="text-sm text-ink-300">
            {b.items.length} seat{b.items.length === 1 ? "" : "s"}, <span className="font-display text-lg font-semibold text-ink-100 tabular-nums">{formatMinor(b.totalMinor)}</span>
          </p>
        </div>
      </header>

      {b.tickets.length > 0 && (
        <section className="space-y-4">
          <div className="no-print flex items-center justify-between">
            <h2 className="font-display text-xl font-semibold">
              Tickets <span className="text-ink-400">({b.tickets.length})</span>
            </h2>
            {b.status === "CONFIRMED" && (
              <Button variant="secondary" className="px-3 py-1.5 text-xs" onClick={() => window.print()}>
                <Printer className="size-3.5" /> Print
              </Button>
            )}
          </div>
          <div className="space-y-4">
            {b.tickets.map((t, i) => (
              <TicketCard key={t.id} ticket={t} booking={b} category={category} venueAddress={show.data?.venue.address} number={i + 1} />
            ))}
          </div>
          <p className="no-print text-xs text-ink-400">Each code admits one person once. Screenshots work, but only the first scan gets in.</p>
        </section>
      )}

      {b.refunds.length > 0 && (
        <section className="no-print card p-5">
          <h2 className="mb-3 font-display text-lg font-semibold">Refunds</h2>
          <ul className="divide-y divide-ink-700 text-sm">
            {b.refunds.map((r, i) => (
              <li key={i} className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
                <span className="text-ink-300">{titleCase(r.reason.split(":")[0]!.replaceAll("_", " "))}</span>
                <span className="flex items-center gap-3">
                  <span className="font-semibold tabular-nums">{formatMinor(r.amountMinor)}</span>
                  <span className={`text-xs font-medium ${r.status === "PROCESSED" ? "text-emerald-300" : r.status === "FAILED" ? "text-red-300" : "text-amber-300"}`}>{titleCase(r.status)}</span>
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

function TicketCard({ ticket, booking, category, venueAddress, number }: { ticket: TicketView; booking: BookingDetail; category: string; venueAddress?: string; number: number }) {
  const { section, row, seat } = parseSeatLabel(ticket.seatLabel);
  const valid = Boolean(ticket.qrPayload);
  return (
    <article
      className={`print-ticket flex flex-col overflow-hidden rounded-2xl border border-ink-700 bg-ink-850 sm:ticket-notch-x sm:flex-row ${valid ? "" : "opacity-70"}`}
      style={{ "--notch-x": `calc(100% - ${STUB_WIDTH}px)` } as CSSProperties}
    >
      <div className="relative h-16 shrink-0 sm:h-auto sm:w-28">
        <Poster seed={booking.eventTitle} category={category} className={`absolute inset-0 size-full ${valid ? "" : "grayscale"}`} />
        <span className="absolute bottom-2 left-3 font-display text-xs font-semibold tracking-widest text-white/90 uppercase sm:top-3 sm:bottom-auto">Admit one</span>
      </div>

      <div className="min-w-0 flex-1 space-y-4 p-5">
        <div>
          <p className="eyebrow">
            Ticket {number} of {booking.tickets.length}
          </p>
          <p className="mt-1 font-display text-xl leading-tight font-semibold">{booking.eventTitle}</p>
        </div>
        <dl className="grid grid-cols-3 gap-3">
          <TicketField label="Section" value={section} />
          <TicketField label="Row" value={row ?? "n/a"} big />
          <TicketField label="Seat" value={seat ?? "n/a"} big />
        </dl>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-300">
          <span className="inline-flex items-center gap-1">
            <CalendarDays className="size-3.5 text-ink-400" /> {formatDate(booking.startsAt, { weekday: "short", day: "numeric", month: "short", year: "numeric" })}
          </span>
          <span className="inline-flex items-center gap-1">
            <Clock className="size-3.5 text-ink-400" /> {formatTime(booking.startsAt)}
          </span>
          <span className="inline-flex items-center gap-1" title={venueAddress}>
            <MapPin className="size-3.5 text-ink-400" /> {booking.venue}, {booking.city}
          </span>
        </div>
      </div>

      <div className="tear-line mx-4 sm:tear-line-y sm:mx-0 sm:my-4 sm:border-t-0" />

      <div className="flex shrink-0 items-center gap-4 p-5 sm:w-[188px] sm:flex-col sm:justify-center sm:gap-3">
        <div>
          {ticket.qrPayload ? (
            <QrCode value={ticket.qrPayload} size={132} label={`Ticket QR code for ${ticket.seatLabel}`} />
          ) : (
            <div className="grid size-[132px] place-items-center rounded-lg border border-dashed border-ink-600 text-xs font-semibold tracking-wider text-ink-400 uppercase">{ticket.voidedAt ? "Void" : "Not valid"}</div>
          )}
        </div>
        <div className="space-y-1 sm:text-center">
          <p className="font-mono text-xs text-ink-300">{booking.reference}</p>
          {ticket.scannedAt ? (
            <p className="inline-flex items-center gap-1 text-xs font-medium text-emerald-300">
              <CheckCircle2 className="size-3.5" /> Admitted
            </p>
          ) : (
            <Barcode seed={ticket.id} className="hidden h-5 w-28 text-ink-600 sm:block" />
          )}
        </div>
      </div>
    </article>
  );
}

function TicketField({ label, value, big = false }: { label: string; value: string; big?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-[10px] font-semibold tracking-[0.16em] text-ink-400 uppercase">{label}</dt>
      <dd className={`mt-0.5 truncate font-semibold ${big ? "font-display text-2xl" : "text-sm leading-8"}`}>{value}</dd>
    </div>
  );
}
