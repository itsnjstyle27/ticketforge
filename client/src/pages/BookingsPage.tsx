import type { BookingSummary } from "@ticketforge/shared";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, MapPin, Ticket } from "lucide-react";
import { type CSSProperties, useState } from "react";
import { Link } from "react-router";
import { BookingStatusBadge } from "../components/BookingStatus";
import { EmptyState, Notice, Skeleton } from "../components/ui";
import { api, errorMessage } from "../lib/api";
import { formatDate, formatMinor, formatTime } from "../lib/format";

/** Width of the date stub; the tear notches sit on its edge. */
const STUB_WIDTH = 88;

export function BookingsPage() {
  const bookings = useQuery({ queryKey: ["bookings"], queryFn: () => api<{ items: BookingSummary[] }>("/bookings") });
  const [now] = useState(() => Date.now());

  if (bookings.isError) return <Notice tone="danger">{errorMessage(bookings.error)}</Notice>;
  const items = bookings.data?.items ?? [];
  const upcoming = items.filter((b) => new Date(b.startsAt).getTime() >= now);
  const past = items.filter((b) => new Date(b.startsAt).getTime() < now);

  return (
    <div className="mx-auto max-w-4xl space-y-8">
      <div>
        <p className="eyebrow">Your wallet</p>
        <h1 className="mt-1 font-display text-3xl font-semibold tracking-tight">My tickets</h1>
      </div>
      {bookings.isPending ? (
        <div className="space-y-3" role="status">
          <span className="sr-only">Loading your tickets</span>
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-24 rounded-2xl" />
          ))}
        </div>
      ) : items.length === 0 ? (
        <EmptyState icon={<Ticket className="size-6 -rotate-12" />} title="No bookings yet">
          <p>Tickets you buy show up here, ready to scan at the door.</p>
          <Link to="/" className="mt-3 inline-block font-semibold text-brand-300 hover:underline">
            Find something to see
          </Link>
        </EmptyState>
      ) : (
        <>
          <List title="Upcoming" items={upcoming} />
          <List title="Past" items={past} muted />
        </>
      )}
    </div>
  );
}

function List({ title, items, muted = false }: { title: string; items: BookingSummary[]; muted?: boolean }) {
  if (items.length === 0) return null;
  return (
    <section className="space-y-3">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-ink-300">
        {title}
        <span className="rounded-full bg-ink-800 px-2 py-0.5 text-xs text-ink-400 ring-1 ring-ink-700">{items.length}</span>
      </h2>
      <div className="grid gap-3">
        {items.map((b, i) => (
          <Link
            key={b.id}
            to={`/bookings/${b.id}`}
            className={`group ticket-notch-x flex animate-rise overflow-hidden rounded-2xl border border-ink-700/80 bg-ink-850 transition-colors hover:border-ink-500 ${muted ? "opacity-70 hover:opacity-100" : ""}`}
            style={{ "--notch-x": `${STUB_WIDTH}px`, animationDelay: `${Math.min(i, 8) * 40}ms` } as CSSProperties}
          >
            <div className="flex shrink-0 flex-col items-center justify-center bg-ink-800/60 py-4 leading-none" style={{ width: STUB_WIDTH }}>
              <p className="text-[10px] font-bold tracking-[0.18em] text-brand-300 uppercase">{formatDate(b.startsAt, { month: "short" })}</p>
              <p className="mt-1 font-display text-3xl font-semibold tabular-nums">{formatDate(b.startsAt, { day: "numeric" })}</p>
              <p className="mt-1 text-[11px] text-ink-400">{formatDate(b.startsAt, { weekday: "short" })}</p>
            </div>
            <div className="tear-line-y my-3" />
            <div className="flex min-w-0 flex-1 flex-col gap-2 p-4 sm:flex-row sm:items-center sm:gap-4">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="truncate font-display text-lg font-semibold group-hover:text-brand-300">{b.eventTitle}</p>
                  <BookingStatusBadge status={b.status} />
                </div>
                <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-ink-300">
                  <span>{formatTime(b.startsAt)}</span>
                  <span className="inline-flex min-w-0 items-center gap-1">
                    <MapPin className="size-3.5 shrink-0 text-ink-400" />
                    <span className="truncate">
                      {b.venue}, {b.city}
                    </span>
                  </span>
                </p>
              </div>
              <div className="flex items-center gap-4 text-sm sm:text-right">
                <div>
                  <p className="font-semibold tabular-nums">{formatMinor(b.totalMinor)}</p>
                  <p className="text-xs text-ink-400">
                    {b.seatCount} seat{b.seatCount === 1 ? "" : "s"}, <span className="font-mono">{b.reference}</span>
                  </p>
                </div>
                <ChevronRight className="ml-auto size-5 text-ink-500 transition-transform group-hover:translate-x-0.5 group-hover:text-ink-200" />
              </div>
            </div>
          </Link>
        ))}
      </div>
    </section>
  );
}
