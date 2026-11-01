import { EVENT_CATEGORIES, type EventListItem, type Page } from "@ticketforge/shared";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { MousePointerClick, QrCode, Search, SearchX, Timer, X } from "lucide-react";
import { type CSSProperties, useDeferredValue, useState } from "react";
import { Link } from "react-router";
import { Barcode } from "../components/Barcode";
import { EventCard, EventCardSkeleton } from "../components/EventCard";
import { Poster } from "../components/Poster";
import { Button, EmptyState, Notice, Skeleton } from "../components/ui";
import { api, errorMessage } from "../lib/api";
import { categories, categoryOf } from "../lib/categories";
import { formatDate, formatMinor, formatTime } from "../lib/format";

const steps = [
  { icon: MousePointerClick, title: "Pick on a live map", body: "Every seat changes colour the moment someone holds or buys it. If it is lit, it is yours to take." },
  { icon: Timer, title: "Hold while you pay", body: "Your seats are locked to you alone for a few minutes. Walk away and they return to the map by themselves." },
  { icon: QrCode, title: "Walk in with one scan", body: "Tickets are signed and single use. The first scan admits; every copy after it is turned away." },
];

export function HomePage() {
  const [q, setQ] = useState("");
  const [city, setCity] = useState("");
  const [category, setCategory] = useState<string>("");
  const [from, setFrom] = useState("");
  const query = useDeferredValue(q.trim());
  const filtered = Boolean(query || city || category || from);

  const cities = useQuery({ queryKey: ["cities"], queryFn: () => api<{ cities: string[] }>("/events/cities"), staleTime: 300_000 });
  const featured = useQuery({ queryKey: ["events", "featured"], queryFn: () => api<Page<EventListItem>>("/events?limit=6"), staleTime: 60_000 });
  const events = useInfiniteQuery({
    queryKey: ["events", { query, city, category, from }],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ limit: "12" });
      if (query) params.set("q", query);
      if (city) params.set("city", city);
      if (category) params.set("category", category);
      if (from) params.set("from", from);
      if (pageParam) params.set("cursor", pageParam);
      return api<Page<EventListItem>>(`/events?${params}`);
    },
    getNextPageParam: (last) => last.nextCursor,
    staleTime: 15_000,
  });
  const items = events.data?.pages.flatMap((p) => p.items) ?? [];
  const onSale = featured.data?.items.filter((i) => i.availability !== "SOLD_OUT") ?? [];
  const spotlight = onSale[0] ?? featured.data?.items[0];
  const backdrop = onSale[1] ?? featured.data?.items[1];

  const clear = () => {
    setQ("");
    setCity("");
    setCategory("");
    setFrom("");
  };

  return (
    <div className="space-y-14">
      <section className="relative isolate overflow-hidden rounded-[2rem] border border-ink-700/80 bg-ink-850/70 px-6 py-10 sm:px-10 sm:py-14 lg:grid lg:grid-cols-[1.2fr_1fr] lg:items-center lg:gap-8">
        <div className="absolute inset-0 -z-10 bg-[radial-gradient(ellipse_at_top_right,rgba(251,191,36,0.14),transparent_55%),radial-gradient(ellipse_at_bottom_left,rgba(124,58,237,0.16),transparent_55%)]" />
        {/* A faint field of seats behind the headline. */}
        <div className="absolute inset-0 -z-10 bg-[radial-gradient(circle,rgba(255,255,255,0.07)_1.5px,transparent_1.6px)] [mask-image:linear-gradient(to_bottom,black,transparent_85%)] bg-[length:22px_22px]" />

        <div className="relative animate-rise">
          <p className="inline-flex items-center gap-2 rounded-full border border-ink-600 bg-ink-800/70 px-3 py-1 text-xs font-medium text-ink-200 backdrop-blur">
            <span className="relative flex size-2">
              <span className="absolute inline-flex size-full animate-ping-slow rounded-full bg-emerald-400 opacity-75" />
              <span className="relative inline-flex size-2 rounded-full bg-emerald-400" />
            </span>
            Live seat maps, fair sales
          </p>
          <h1 className="mt-5 font-display text-4xl leading-[1.02] font-semibold tracking-tight text-balance sm:text-6xl">
            Pick your exact seat. <span className="text-gradient">Watch it go live.</span>
          </h1>
          <p className="mt-5 max-w-xl text-ink-300 sm:text-lg">Every seat on the map updates in real time as other people hold and buy. No queue, no refresh button. If you see it, it's free.</p>
          <form
            className="mt-7 flex max-w-lg items-center gap-2 rounded-2xl border border-ink-600 bg-ink-900/80 p-1.5 shadow-xl shadow-black/30 focus-within:border-brand-400 focus-within:ring-4 focus-within:ring-brand-400/10"
            onSubmit={(e) => {
              e.preventDefault();
              document.getElementById("shows")?.scrollIntoView({ behavior: "smooth" });
            }}
          >
            <label className="relative flex-1">
              <span className="sr-only">Search events</span>
              <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-400" />
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search concerts, comedy, theatre..." className="w-full bg-transparent py-2.5 pr-2 pl-9 text-base text-ink-100 placeholder:text-ink-400 focus:outline-none" />
            </label>
            <Button type="submit" className="px-3.5 sm:px-5" aria-label="Find shows">
              <Search className="size-4 sm:hidden" />
              <span className="hidden sm:inline">Find shows</span>
            </Button>
          </form>
          <dl className="mt-8 grid max-w-md grid-cols-3 gap-4 border-t border-ink-700/80 pt-6">
            {[
              ["Live", "seat status"],
              ["Private", "seat holds"],
              ["Signed", "QR tickets"],
            ].map(([value, label]) => (
              <div key={label}>
                <dt className="sr-only">{label}</dt>
                <dd className="font-display text-xl font-semibold text-ink-100">{value}</dd>
                <dd className="text-xs text-ink-400">{label}</dd>
              </div>
            ))}
          </dl>
        </div>

        <div className="relative mt-12 hidden min-h-[420px] lg:mt-0 lg:block" aria-label="Featured show">
          {spotlight ? (
            <>
              {backdrop && (
                <div className="absolute top-6 left-4 w-64 -rotate-[8deg] opacity-50 blur-[1px]" aria-hidden>
                  <div className="h-80 overflow-hidden rounded-3xl border border-white/10">
                    <Poster seed={backdrop.title} category={backdrop.category} className="size-full" />
                  </div>
                </div>
              )}
              <FeaturedTicket item={spotlight} />
            </>
          ) : (
            <Skeleton className="mx-auto h-[420px] w-80 rotate-2 rounded-3xl" />
          )}
        </div>
      </section>

      <section id="shows" className="scroll-mt-24 space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="eyebrow">On sale now</p>
            <h2 className="mt-1 font-display text-2xl font-semibold tracking-tight sm:text-3xl">{query ? `Results for "${query}"` : "Upcoming shows"}</h2>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {filtered && (
              <Button variant="ghost" className="px-3 py-1.5 text-xs" onClick={clear}>
                <X className="size-3.5" /> Clear filters
              </Button>
            )}
            <select value={city} onChange={(e) => setCity(e.target.value)} className="input w-auto py-2" aria-label="City">
              <option value="">All cities</option>
              {cities.data?.cities.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
            <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="input w-auto py-2" aria-label="From date" />
          </div>
        </div>

        <div className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0" role="group" aria-label="Category">
          <CategoryChip active={category === ""} onClick={() => setCategory("")}>
            All shows
          </CategoryChip>
          {EVENT_CATEGORIES.map((key) => (
            <CategoryChip key={key} active={category === key} onClick={() => setCategory(category === key ? "" : key)}>
              {categories[key]?.icon("size-3.5")}
              {categories[key]?.label}
            </CategoryChip>
          ))}
        </div>

        {events.isPending ? (
          <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
            {Array.from({ length: 6 }, (_, i) => (
              <EventCardSkeleton key={i} />
            ))}
          </div>
        ) : events.isError ? (
          <Notice tone="danger" title="Could not load events">
            {errorMessage(events.error)}
          </Notice>
        ) : items.length === 0 ? (
          <EmptyState icon={<SearchX className="size-6" />} title="No shows match">
            <p>Try another city, category or date.</p>
            {filtered && (
              <button onClick={clear} className="mt-3 font-semibold text-brand-300 hover:underline">
                Clear all filters
              </button>
            )}
          </EmptyState>
        ) : (
          <>
            <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
              {items.map((item, i) => (
                <EventCard key={item.scheduleId} item={item} index={i} />
              ))}
            </div>
            {events.hasNextPage && (
              <div className="flex justify-center">
                <Button variant="secondary" busy={events.isFetchingNextPage} onClick={() => void events.fetchNextPage()}>
                  Load more shows
                </Button>
              </div>
            )}
          </>
        )}
      </section>

      <section aria-labelledby="how-it-works" className="space-y-5">
        <div>
          <p className="eyebrow">How it works</p>
          <h2 id="how-it-works" className="mt-1 font-display text-2xl font-semibold tracking-tight">
            Fair for everyone, down to the seat
          </h2>
        </div>
        <ol className="grid gap-4 sm:grid-cols-3">
          {steps.map(({ icon: Icon, title, body }, i) => (
            <li key={title} className="card relative overflow-hidden p-5">
              <span className="absolute -top-3 right-3 font-display text-7xl font-bold text-ink-800 select-none" aria-hidden>
                {i + 1}
              </span>
              <span className="relative grid size-10 place-items-center rounded-xl bg-brand-400/10 text-brand-300 ring-1 ring-brand-400/25">
                <Icon className="size-5" />
              </span>
              <h3 className="relative mt-4 font-display text-lg font-semibold">{title}</h3>
              <p className="relative mt-1 text-sm leading-relaxed text-ink-300">{body}</p>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}

function CategoryChip({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      aria-pressed={active}
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-3.5 py-1.5 text-sm font-medium transition-colors ${
        active ? "bg-ink-100 text-ink-950" : "border border-ink-700 bg-ink-850 text-ink-300 hover:border-ink-500 hover:text-ink-100"
      }`}
    >
      {children}
    </button>
  );
}

function FeaturedTicket({ item }: { item: EventListItem }) {
  const category = categoryOf(item.category);
  return (
    <Link to={`/shows/${item.scheduleId}`} className="group absolute top-0 right-2 block w-80 rotate-[4deg] transition-transform duration-500 hover:rotate-1 xl:right-8">
      <div className="absolute -inset-8 rounded-[3rem] bg-brand-400/10 blur-3xl transition-colors group-hover:bg-brand-400/20" aria-hidden />
      <article className="ticket-notch relative overflow-hidden rounded-3xl border border-white/10 bg-ink-850 shadow-2xl shadow-black/60" style={{ "--notch": "250px" } as CSSProperties}>
        <div className="relative h-[250px]">
          <Poster seed={item.title} category={item.category} className="absolute inset-0 size-full" />
          <div className="absolute inset-0 bg-gradient-to-t from-ink-950 via-ink-950/20 to-transparent" />
          <span className="absolute top-4 left-4 inline-flex items-center gap-1.5 rounded-full bg-brand-400 px-2.5 py-1 text-[11px] font-bold text-ink-950">Featured</span>
          <span className="absolute top-4 right-4 inline-flex items-center gap-1.5 rounded-full bg-black/45 px-2.5 py-1 text-[11px] font-semibold text-white ring-1 ring-white/15 backdrop-blur">
            {category.icon("size-3")} {category.label}
          </span>
          <div className="absolute inset-x-5 bottom-4">
            <p className="font-display text-2xl leading-tight font-semibold text-balance text-white">{item.title}</p>
            <p className="mt-1 truncate text-xs text-white/70">
              {item.venue}, {item.city}
            </p>
          </div>
        </div>
        <div className="tear-line mx-4" />
        <dl className="grid grid-cols-3 gap-3 px-5 pt-4 text-sm">
          <div>
            <dt className="eyebrow text-[10px]">Date</dt>
            <dd className="mt-0.5 font-semibold">{formatDate(item.startsAt, { day: "numeric", month: "short" })}</dd>
          </div>
          <div>
            <dt className="eyebrow text-[10px]">Doors</dt>
            <dd className="mt-0.5 font-semibold">{formatTime(item.startsAt)}</dd>
          </div>
          <div>
            <dt className="eyebrow text-[10px]">From</dt>
            <dd className="mt-0.5 font-semibold tabular-nums">{formatMinor(item.fromPriceMinor)}</dd>
          </div>
        </dl>
        <div className="flex items-center justify-between gap-4 px-5 pt-3 pb-5">
          <Barcode seed={item.title} className="h-9 w-28 text-ink-500" />
          <span className="rounded-xl bg-brand-400 px-3.5 py-2 text-sm font-semibold text-ink-950 transition-colors group-hover:bg-brand-300">Pick seats</span>
        </div>
      </article>
    </Link>
  );
}
