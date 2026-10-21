import type { EventListItem } from "@ticketforge/shared";
import { CalendarDays, MapPin } from "lucide-react";
import { Link } from "react-router";
import { categoryOf } from "../lib/categories";
import { useRemaining } from "../lib/clock";
import { formatDate, formatDuration, formatMinor, formatTime } from "../lib/format";
import { Badge } from "./ui";

export function EventCard({ item }: { item: EventListItem }) {
  const category = categoryOf(item.category);
  const untilSales = useRemaining(item.salesOpenAt, 1000);
  const notYet = untilSales !== null && untilSales > 0;
  return (
    <Link
      to={`/shows/${item.scheduleId}`}
      className="group card flex flex-col overflow-hidden transition-all hover:-translate-y-0.5 hover:border-ink-500 hover:shadow-xl hover:shadow-black/30"
    >
      <div className={`relative h-36 bg-gradient-to-br ${category.gradient}`}>
        <div className="absolute inset-0 bg-[radial-gradient(circle_at_80%_20%,rgba(255,255,255,0.25),transparent_55%)]" />
        <div className="absolute right-4 bottom-3 text-white/85 transition-transform group-hover:scale-110">{category.icon("size-12")}</div>
        <div className="absolute top-3 left-3 flex gap-1.5">
          <span className="rounded-full bg-black/35 px-2.5 py-0.5 text-xs font-semibold text-white backdrop-blur">{category.label}</span>
          {item.availability === "ALMOST_GONE" && <Badge tone="warning" className="bg-amber-400/90 text-ink-950">Almost gone</Badge>}
          {item.availability === "SOLD_OUT" && <Badge tone="danger" className="bg-red-500/90 text-white">Sold out</Badge>}
        </div>
        <div className="absolute bottom-3 left-3 rounded-lg bg-black/40 px-2.5 py-1 text-center text-white backdrop-blur">
          <p className="text-[10px] font-semibold tracking-widest uppercase">{formatDate(item.startsAt, { month: "short" })}</p>
          <p className="text-lg leading-none font-bold">{formatDate(item.startsAt, { day: "numeric" })}</p>
        </div>
      </div>
      <div className="flex flex-1 flex-col gap-2 p-4">
        <h3 className="line-clamp-2 leading-snug font-semibold group-hover:text-brand-300">{item.title}</h3>
        <p className="flex items-center gap-1.5 text-sm text-ink-300">
          <CalendarDays className="size-3.5 shrink-0" />
          {formatDate(item.startsAt)} · {formatTime(item.startsAt)}
        </p>
        <p className="flex items-center gap-1.5 text-sm text-ink-300">
          <MapPin className="size-3.5 shrink-0" />
          <span className="truncate">
            {item.venue}, {item.city}
          </span>
        </p>
        <div className="mt-auto flex items-center justify-between pt-2">
          <p className="text-sm">
            <span className="text-ink-400">from </span>
            <span className="font-semibold">{formatMinor(item.fromPriceMinor)}</span>
          </p>
          {notYet ? <Badge tone="brand">Sales open in {formatDuration(untilSales)}</Badge> : <span className="text-xs font-semibold text-brand-300 group-hover:underline">Pick seats →</span>}
        </div>
      </div>
    </Link>
  );
}
