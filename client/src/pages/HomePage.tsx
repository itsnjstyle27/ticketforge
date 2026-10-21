import { EVENT_CATEGORIES, type EventListItem, type Page } from "@ticketforge/shared";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Search, SearchX } from "lucide-react";
import { useDeferredValue, useState } from "react";
import { EventCard } from "../components/EventCard";
import { Button, EmptyState, Notice, Spinner } from "../components/ui";
import { api, errorMessage } from "../lib/api";
import { categories } from "../lib/categories";

export function HomePage() {
  const [q, setQ] = useState("");
  const [city, setCity] = useState("");
  const [category, setCategory] = useState<string>("");
  const [from, setFrom] = useState("");
  const query = useDeferredValue(q.trim());

  const cities = useQuery({ queryKey: ["cities"], queryFn: () => api<{ cities: string[] }>("/events/cities"), staleTime: 300_000 });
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

  return (
    <div className="space-y-8">
      <section className="relative overflow-hidden rounded-3xl border border-ink-700 bg-ink-850 px-6 py-10 sm:px-10 sm:py-14">
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top_right,rgba(251,191,36,0.16),transparent_55%),radial-gradient(ellipse_at_bottom_left,rgba(124,58,237,0.18),transparent_50%)]" />
        <div className="relative max-w-2xl">
          <p className="mb-3 text-xs font-semibold tracking-[0.2em] text-brand-300 uppercase">Live seat maps · fair sales</p>
          <h1 className="text-3xl leading-tight font-bold tracking-tight sm:text-5xl">Pick your exact seat. Watch it go live.</h1>
          <p className="mt-4 text-ink-300 sm:text-lg">Every seat on the map updates in real time as other people hold and buy. If you see it, it's free.</p>
          <label className="relative mt-6 block max-w-lg">
            <span className="sr-only">Search events</span>
            <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-ink-400" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search concerts, comedy, theatre..." className="input py-3 pl-10 text-base" />
          </label>
        </div>
      </section>

      <section className="flex flex-wrap items-center gap-2" aria-label="Filters">
        <button onClick={() => setCategory("")} className={`rounded-full px-3.5 py-1.5 text-sm font-medium ${category === "" ? "bg-ink-100 text-ink-950" : "bg-ink-800 text-ink-300 hover:text-ink-100"}`}>
          All
        </button>
        {EVENT_CATEGORIES.map((key) => (
          <button
            key={key}
            onClick={() => setCategory(category === key ? "" : key)}
            className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-sm font-medium ${category === key ? "bg-ink-100 text-ink-950" : "bg-ink-800 text-ink-300 hover:text-ink-100"}`}
          >
            {categories[key]?.icon("size-3.5")}
            {categories[key]?.label}
          </button>
        ))}
        <div className="ml-auto flex gap-2">
          <select value={city} onChange={(e) => setCity(e.target.value)} className="input w-auto py-1.5" aria-label="City">
            <option value="">All cities</option>
            {cities.data?.cities.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="input w-auto py-1.5" aria-label="From date" />
        </div>
      </section>

      {events.isPending ? (
        <Spinner label="Finding shows" />
      ) : events.isError ? (
        <Notice tone="danger" title="Could not load events">
          {errorMessage(events.error)}
        </Notice>
      ) : items.length === 0 ? (
        <EmptyState icon={<SearchX className="size-6" />} title="No shows match">
          Try another city, category or date.
        </EmptyState>
      ) : (
        <>
          <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {items.map((item) => (
              <EventCard key={item.scheduleId} item={item} />
            ))}
          </div>
          {events.hasNextPage && (
            <div className="flex justify-center">
              <Button variant="secondary" busy={events.isFetchingNextPage} onClick={() => void events.fetchNextPage()}>
                Load more
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
