import type { BookingSummary } from "@ticketforge/shared";
import { useQuery } from "@tanstack/react-query";
import { CalendarDays, MapPin, Ticket } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import { BookingStatusBadge } from "../components/BookingStatus";
import { EmptyState, Notice, Spinner } from "../components/ui";
import { api, errorMessage } from "../lib/api";
import { formatDateTime, formatMinor } from "../lib/format";

export function BookingsPage() {
  const bookings = useQuery({ queryKey: ["bookings"], queryFn: () => api<{ items: BookingSummary[] }>("/bookings") });
  const [now] = useState(() => Date.now());
  if (bookings.isPending) return <Spinner label="Loading your tickets" />;
  if (bookings.isError) return <Notice tone="danger">{errorMessage(bookings.error)}</Notice>;

  const upcoming = bookings.data.items.filter((b) => new Date(b.startsAt).getTime() >= now);
  const past = bookings.data.items.filter((b) => new Date(b.startsAt).getTime() < now);

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold tracking-tight">My tickets</h1>
      {bookings.data.items.length === 0 ? (
        <EmptyState icon={<Ticket className="size-6" />} title="No bookings yet">
          <Link to="/" className="font-semibold text-brand-300 hover:underline">
            Find something to see
          </Link>
        </EmptyState>
      ) : (
        <>
          <List title="Upcoming" items={upcoming} />
          {past.length > 0 && <List title="Past" items={past} />}
        </>
      )}
    </div>
  );
}

function List({ title, items }: { title: string; items: BookingSummary[] }) {
  if (items.length === 0) return null;
  return (
    <section className="space-y-3">
      <h2 className="text-sm font-semibold tracking-wide text-ink-400 uppercase">{title}</h2>
      <div className="grid gap-3">
        {items.map((b) => (
          <Link key={b.id} to={`/bookings/${b.id}`} className="card flex flex-col gap-3 p-4 transition-colors hover:border-ink-500 sm:flex-row sm:items-center">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <p className="truncate font-semibold">{b.eventTitle}</p>
                <BookingStatusBadge status={b.status} />
              </div>
              <p className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-ink-300">
                <span className="inline-flex items-center gap-1.5">
                  <CalendarDays className="size-3.5" /> {formatDateTime(b.startsAt)}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <MapPin className="size-3.5" /> {b.venue}, {b.city}
                </span>
              </p>
            </div>
            <div className="flex items-center gap-4 text-sm sm:text-right">
              <span className="font-mono text-xs text-ink-400">{b.reference}</span>
              <span className="text-ink-300">
                {b.seatCount} seat{b.seatCount === 1 ? "" : "s"}
              </span>
              <span className="font-semibold tabular-nums">{formatMinor(b.totalMinor)}</span>
            </div>
          </Link>
        ))}
      </div>
    </section>
  );
}
