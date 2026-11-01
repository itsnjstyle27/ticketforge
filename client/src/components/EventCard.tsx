import type { EventListItem } from "@ticketforge/shared";
import { ArrowRight, Flame, MapPin } from "lucide-react";
import type { CSSProperties } from "react";
import { Link } from "react-router";
import { categoryOf } from "../lib/categories";
import { useRemaining } from "../lib/clock";
import { formatDate, formatDuration, formatMinor, formatTime } from "../lib/format";
import { Poster } from "./Poster";
import { Skeleton } from "./ui";

/** Poster height in px; the ticket's side notches sit exactly on the tear line below it. */
const POSTER_HEIGHT = 176;

export function EventCard({ item, index = 0 }: { item: EventListItem; index?: number }) {
  const category = categoryOf(item.category);
  const untilSales = useRemaining(item.salesOpenAt, 1000);
  const notYet = untilSales !== null && untilSales > 0;
  const soldOut = item.availability === "SOLD_OUT";

  return (
    <Link
      to={`/shows/${item.scheduleId}`}
      className="group block animate-rise transition-[translate,filter] duration-300 hover:-translate-y-1 hover:drop-shadow-[0_22px_28px_rgba(0,0,0,0.5)]"
      style={{ animationDelay: `${Math.min(index % 12, 8) * 45}ms` }}
    >
      <article
        className="ticket-notch flex h-full flex-col overflow-hidden rounded-2xl border border-ink-700/80 bg-ink-850 transition-colors group-hover:border-ink-500"
        style={{ "--notch": `${POSTER_HEIGHT}px` } as CSSProperties}
      >
        <div className="relative overflow-hidden" style={{ height: POSTER_HEIGHT }}>
          <Poster seed={item.title} category={item.category} className={`absolute inset-0 size-full transition-transform duration-700 group-hover:scale-105 ${soldOut ? "grayscale" : ""}`} />
          <div className="absolute inset-0 bg-gradient-to-t from-ink-950 via-ink-950/35 to-transparent" />
          <div className="absolute inset-x-3 top-3 flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-black/45 px-2.5 py-1 text-[11px] font-semibold text-white ring-1 ring-white/15 backdrop-blur-md">
              {category.icon("size-3")} {category.label}
            </span>
            {item.availability === "ALMOST_GONE" && (
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-400 px-2.5 py-1 text-[11px] font-bold text-ink-950">
                <Flame className="size-3" /> Almost gone
              </span>
            )}
            {soldOut && <span className="rounded-full bg-ink-950/80 px-2.5 py-1 text-[11px] font-bold text-ink-200 ring-1 ring-white/15">Sold out</span>}
          </div>
          <div className="absolute inset-x-4 bottom-3">
            <h3 className="line-clamp-2 font-display text-xl leading-[1.1] font-semibold text-balance text-white">{item.title}</h3>
            <p className="mt-1.5 flex items-center gap-1 text-xs text-white/70">
              <MapPin className="size-3 shrink-0" />
              <span className="truncate">
                {item.venue}, {item.city}
              </span>
            </p>
          </div>
        </div>

        <div className="tear-line mx-3" />

        <div className="flex flex-1 items-center gap-4 px-4 py-3.5">
          <div className="w-10 text-center leading-none">
            <p className="text-[10px] font-bold tracking-[0.18em] text-brand-300 uppercase">{formatDate(item.startsAt, { month: "short" })}</p>
            <p className="mt-1 font-display text-3xl font-semibold tabular-nums">{formatDate(item.startsAt, { day: "numeric" })}</p>
          </div>
          <div className="min-w-0 flex-1 border-l border-ink-700 pl-4">
            <p className="truncate text-sm font-medium text-ink-100">
              {formatDate(item.startsAt, { weekday: "long" })}, {formatTime(item.startsAt)}
            </p>
            <p className="text-xs text-ink-400">
              from <span className="font-semibold text-ink-200 tabular-nums">{formatMinor(item.fromPriceMinor)}</span>
            </p>
          </div>
          {notYet ? (
            <span className="shrink-0 rounded-lg bg-brand-400/10 px-2 py-1 text-center text-[10px] leading-tight font-semibold text-brand-300 ring-1 ring-brand-400/25">
              Opens in
              <span className="block text-xs tabular-nums">{formatDuration(untilSales)}</span>
            </span>
          ) : (
            <span
              className={`grid size-9 shrink-0 place-items-center rounded-full ring-1 transition-colors ${
                soldOut ? "bg-ink-800 text-ink-500 ring-ink-700" : "bg-ink-800 text-ink-200 ring-ink-600 group-hover:bg-brand-400 group-hover:text-ink-950 group-hover:ring-brand-400"
              }`}
              aria-hidden
            >
              <ArrowRight className="size-4" />
            </span>
          )}
        </div>
      </article>
    </Link>
  );
}

export function EventCardSkeleton() {
  return (
    <div className="overflow-hidden rounded-2xl border border-ink-700/80 bg-ink-850" aria-hidden>
      <Skeleton className="rounded-none" style={{ height: POSTER_HEIGHT }} />
      <div className="flex items-center gap-4 p-4">
        <Skeleton className="h-10 w-10" />
        <div className="flex-1 space-y-2">
          <Skeleton className="h-3.5 w-2/3" />
          <Skeleton className="h-3 w-1/3" />
        </div>
      </div>
    </div>
  );
}
