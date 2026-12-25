import type { HoldView, ScheduleDetail, SeatMapResponse, SeatUpdate } from "@ticketforge/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, CalendarDays, Clock, Flame, LayoutGrid, List, MapPin, Minus, Plus, Radio, Ticket, Wand2, X } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { Poster } from "../components/Poster";
import { SeatCanvas } from "../components/seatmap/SeatCanvas";
import { SeatLegend, SeatList } from "../components/seatmap/SeatList";
import { freeBySection } from "../components/seatmap/geometry";
import { Button, Notice, Skeleton, toast } from "../components/ui";
import { ApiError, api, errorMessage, newIdempotencyKey } from "../lib/api";
import { useAuth } from "../lib/auth";
import { categoryOf } from "../lib/categories";
import { syncServerClock, useRemaining } from "../lib/clock";
import { formatDate, formatDateTime, formatDuration, formatMinor, formatTime } from "../lib/format";
import { useLiveSeatStatus } from "../lib/live-status";
import { NotFoundPage } from "./NotFoundPage";

const MAX_SEATS = 8;

type HoldRequest = { kind: "seats"; seatIds: string[] } | { kind: "best"; quantity: number };

/** Keyed by show, so that switching to another date starts with nothing selected. */
export function SchedulePage() {
  const { scheduleId = "" } = useParams();
  return <Show key={scheduleId} scheduleId={scheduleId} />;
}

function Show({ scheduleId }: { scheduleId: string }) {
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const { user, status: authStatus } = useAuth();

  const detail = useQuery({
    queryKey: ["schedule", scheduleId],
    queryFn: async () => {
      const started = Date.now();
      const data = await api<ScheduleDetail>(`/schedules/${scheduleId}`);
      syncServerClock(data.serverTime, started);
      return data;
    },
  });
  const seatmap = useQuery({
    queryKey: ["seatmap", scheduleId, user?.id ?? null],
    enabled: authStatus !== "loading" && detail.isSuccess,
    staleTime: Infinity,
    queryFn: async () => {
      const started = Date.now();
      const data = await api<SeatMapResponse>(`/schedules/${scheduleId}/seatmap`);
      syncServerClock(data.serverTime, started);
      return data;
    },
  });

  const layout = seatmap.data?.layout;
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [view, setView] = useState<"map" | "list">("map");
  const [quantity, setQuantity] = useState(2);
  // Hovering a ticket type previews its section on the map; clicking pins it.
  const [hoverSection, setHoverSection] = useState<number | null>(null);
  const [pinnedSection, setPinnedSection] = useState<number | null>(null);
  const salesRemaining = useRemaining(detail.data?.salesOpenAt, 500);
  const salesOpen = salesRemaining !== null && salesRemaining <= 0;
  const holdRemaining = useRemaining(seatmap.data?.myHold?.expiresAt);
  // A hold that ran out while the page was open is over: the map is free to pick from again.
  const myHold = holdRemaining !== null && holdRemaining > 0 ? (seatmap.data?.myHold ?? null) : null;
  const mine = useMemo(() => new Set(myHold?.seats.map((s) => s.seatId) ?? []), [myHold]);

  // A seat someone else grabs while it sits in your selection leaves the selection, with a note.
  // Handled where the change arrives (the socket callback), not by an effect watching state.
  const onSeatUpdates = (updates: SeatUpdate[]) => {
    const taken = updates.filter(([id, state]) => state !== "A" && selected.has(id)).map(([id]) => id);
    if (taken.length === 0) return;
    setSelected((prev) => new Set([...prev].filter((id) => !taken.includes(id))));
    const labels = taken.map((id) => layout?.seats.find((s) => s.seatId === id)?.label).filter(Boolean);
    toast.warning(`${labels.join(", ")} ${labels.length === 1 ? "was" : "were"} just taken by someone else.`);
  };
  const { status, index, live, resync } = useLiveSeatStatus(scheduleId, seatmap.data, seatmap.dataUpdatedAt, onSeatUpdates);
  const freeCounts = useMemo(() => (layout ? freeBySection(layout, status) : []), [layout, status]);
  // The part of the selection that can still be held: a resync may show a seat taken.
  const picked = useMemo(() => new Set([...selected].filter((id) => status[index.get(id) ?? -1] === "A")), [selected, status, index]);

  const isClickable = useCallback(
    (i: number) => salesOpen && !myHold && status[i] === "A" && !mine.has(layout?.seats[i]?.seatId ?? ""),
    [salesOpen, myHold, status, mine, layout],
  );

  const toggleSeat = useCallback(
    (i: number) => {
      const id = layout?.seats[i]?.seatId;
      if (!id) return;
      if (!picked.has(id) && picked.size >= MAX_SEATS) return toast.info(`You can pick up to ${MAX_SEATS} seats at a time.`);
      setSelected((prev) => {
        const next = new Set(prev);
        if (!next.delete(id)) next.add(id);
        return next;
      });
    },
    [layout, picked],
  );

  const goToLogin = () => navigate("/login", { state: { from: location.pathname } });

  const hold = useMutation({
    mutationFn: (request: HoldRequest) =>
      request.kind === "seats"
        ? api<HoldView>("/holds", { method: "POST", body: { scheduleId, seatIds: request.seatIds }, idempotencyKey: newIdempotencyKey() })
        : api<HoldView>("/holds/best-available", { method: "POST", body: { scheduleId, quantity: request.quantity }, idempotencyKey: newIdempotencyKey() }),
    onSuccess: (view) => {
      syncServerClock(view.serverTime);
      setSelected(new Set());
      queryClient.setQueryData(["hold", view.holdId], view);
      void queryClient.invalidateQueries({ queryKey: ["seatmap", scheduleId] });
      navigate(`/checkout/${view.holdId}`);
    },
    onError: (error) => {
      if (error instanceof ApiError && error.status === 401) return goToLogin();
      if (error instanceof ApiError && error.code === "SEATS_UNAVAILABLE") {
        const gone = (error.details?.unavailableSeatIds as string[] | undefined) ?? [];
        setSelected((prev) => new Set([...prev].filter((id) => !gone.includes(id))));
        toast.warning("Someone beat you to one of those seats. Pick another.");
        void resync();
        return;
      }
      // The reply may be lost although the hold was made, or made in another tab: show it if so.
      if (!(error instanceof ApiError) || error.code === "HOLD_LIMIT") void queryClient.invalidateQueries({ queryKey: ["seatmap", scheduleId] });
      toast.error(errorMessage(error));
    },
  });

  const release = useMutation({
    mutationFn: (holdId: string) => api(`/holds/${holdId}`, { method: "DELETE" }),
    onSuccess: () => {
      toast.info("Seats released.");
      void queryClient.invalidateQueries({ queryKey: ["seatmap", scheduleId] });
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  if (detail.isError) return detail.error instanceof ApiError && detail.error.status === 404 ? <NotFoundPage /> : <Notice tone="danger">{errorMessage(detail.error)}</Notice>;
  if (!detail.data) return <ShowSkeleton />;

  const show = detail.data;
  const category = categoryOf(show.event.category);
  const selectedSeats = layout ? [...picked].map((id) => layout.seats[index.get(id)!]!) : [];
  const total = selectedSeats.reduce((sum, s) => sum + (layout?.sections[s.sectionIdx]?.priceMinor ?? 0), 0);
  const freeCount = freeCounts.reduce((a, b) => a + b, 0);
  const prices = show.ticketTypes.map((t) => t.priceMinor);
  const submitSelection = () => (user ? hold.mutate({ kind: "seats", seatIds: selectedSeats.map((s) => s.seatId) }) : goToLogin());
  const focusSection = hoverSection ?? pinnedSection;

  return (
    <div className="space-y-6 pb-24 lg:pb-0">
      <Link to="/" className="inline-flex items-center gap-1.5 text-sm text-ink-300 hover:text-ink-100">
        <ArrowLeft className="size-4" /> All events
      </Link>

      <header className="relative isolate overflow-hidden rounded-[2rem] border border-ink-700/80 bg-ink-950">
        <Poster seed={show.event.title} category={show.event.category} className="absolute inset-0 -z-20 size-full opacity-70" />
        <div className="absolute inset-0 -z-10 bg-gradient-to-r from-ink-950 via-ink-950/85 to-ink-950/30" />
        <div className="absolute inset-0 -z-10 bg-gradient-to-t from-ink-950/90 via-transparent to-transparent" />
        <div className="grid items-end gap-6 p-6 sm:p-8 md:grid-cols-[170px_minmax(0,1fr)] lg:grid-cols-[190px_minmax(0,1fr)_240px]">
          <div className="hidden aspect-[3/4] -rotate-2 overflow-hidden rounded-2xl border border-white/15 shadow-2xl shadow-black/60 md:block">
            <Poster seed={show.event.title} category={show.event.category} className="size-full" />
          </div>
          <div className="min-w-0 animate-rise space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-black/40 px-2.5 py-1 text-xs font-semibold text-white ring-1 ring-white/15 backdrop-blur">
                {category.icon("size-3.5")} {category.label}
              </span>
              {show.availability === "ALMOST_GONE" && (
                <span className="inline-flex items-center gap-1 rounded-full bg-amber-400 px-2.5 py-1 text-xs font-bold text-ink-950">
                  <Flame className="size-3" /> Almost gone
                </span>
              )}
              {show.availability === "SOLD_OUT" && <span className="rounded-full bg-ink-800 px-2.5 py-1 text-xs font-bold text-ink-200 ring-1 ring-ink-600">Sold out</span>}
            </div>
            <h1 className="font-display text-3xl leading-[1.05] font-semibold tracking-tight text-balance text-white sm:text-5xl">{show.event.title}</h1>
            <div className="flex flex-wrap gap-2 text-sm">
              <MetaChip icon={<CalendarDays className="size-4" />}>{formatDate(show.startsAt, { weekday: "long", day: "numeric", month: "long" })}</MetaChip>
              <MetaChip icon={<Clock className="size-4" />}>{formatTime(show.startsAt)}</MetaChip>
              <MetaChip icon={<MapPin className="size-4" />} title={show.venue.address}>
                {show.venue.name}, {show.venue.city}
              </MetaChip>
            </div>
            <p className="max-w-2xl text-sm leading-relaxed whitespace-pre-line text-ink-200">{show.event.description}</p>
          </div>
          <div className="space-y-4 md:col-span-2 lg:col-span-1">
            <div className="rounded-2xl border border-white/10 bg-ink-950/60 p-4 backdrop-blur-md">
              <p className="eyebrow">Tickets</p>
              <p className="mt-1 font-display text-2xl font-semibold tabular-nums">
                {prices.length ? formatMinor(Math.min(...prices)) : "n/a"}
                {prices.length > 1 && <span className="text-base text-ink-400"> to {formatMinor(Math.max(...prices))}</span>}
              </p>
              <p className="mt-1 text-xs text-ink-400">All prices include taxes. Up to {MAX_SEATS} seats per order.</p>
            </div>
            {show.otherSchedules.length > 0 && (
              <div>
                <p className="eyebrow mb-2">Other dates</p>
                <div className="flex flex-wrap gap-2">
                  {show.otherSchedules.map((o) => (
                    <Link key={o.scheduleId} to={`/shows/${o.scheduleId}`} className="rounded-xl border border-white/10 bg-ink-950/50 px-3 py-1.5 text-sm backdrop-blur transition-colors hover:border-brand-400">
                      <span className="font-semibold">{formatDate(o.startsAt, { day: "numeric", month: "short" })}</span>
                      <span className="text-ink-400"> {o.city}</span>
                    </Link>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </header>

      {!salesOpen && salesRemaining !== null && <SalesCountdown remaining={salesRemaining} opensAt={show.salesOpenAt} />}
      {myHold && holdRemaining !== null && (
        <Notice
          tone="success"
          title={`You're holding ${myHold.seats.length} seat${myHold.seats.length === 1 ? "" : "s"}, ${formatDuration(holdRemaining)} left`}
          action={
            <div className="flex shrink-0 gap-2">
              <Button variant="ghost" className="px-2 py-1 text-xs" busy={release.isPending} onClick={() => release.mutate(myHold.holdId)}>
                Release
              </Button>
              <Button className="px-3 py-1 text-xs" onClick={() => navigate(`/checkout/${myHold.holdId}`)}>
                Continue to payment
              </Button>
            </div>
          }
        >
          {myHold.seats.map((s) => s.label).join(", ")}
        </Notice>
      )}

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        <section className="card min-w-0 p-4 sm:p-5" aria-label="Seat selection">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-xl font-semibold">Choose your seats</h2>
              <p className="text-xs text-ink-400">{layout ? `${freeCount.toLocaleString("en-IN")} of ${layout.seats.length.toLocaleString("en-IN")} seats available` : "Loading the live map"}</p>
            </div>
            <div className="flex items-center gap-2">
              <span
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ring-1 ring-inset ${live ? "bg-emerald-500/10 text-emerald-300 ring-emerald-400/25" : "bg-ink-700 text-ink-300 ring-ink-600"}`}
                title={live ? "Receiving live updates" : "Reconnecting"}
              >
                <Radio className={`size-3 ${live ? "animate-pulse" : ""}`} /> {live ? "Live" : "Connecting"}
              </span>
              <div className="flex rounded-xl border border-ink-600 bg-ink-900/60 p-0.5" role="group" aria-label="View">
                <button onClick={() => setView("map")} aria-pressed={view === "map"} className={`rounded-lg px-2.5 py-1 ${view === "map" ? "bg-ink-700 text-ink-100" : "text-ink-400 hover:text-ink-200"}`} title="Map view">
                  <LayoutGrid className="size-4" />
                  <span className="sr-only">Map view</span>
                </button>
                <button onClick={() => setView("list")} aria-pressed={view === "list"} className={`rounded-lg px-2.5 py-1 ${view === "list" ? "bg-ink-700 text-ink-100" : "text-ink-400 hover:text-ink-200"}`} title="Accessible list view">
                  <List className="size-4" />
                  <span className="sr-only">Accessible list view</span>
                </button>
              </div>
            </div>
          </div>
          {layout ? (
            <div className="space-y-4">
              <div className="grid gap-2 sm:grid-cols-3" role="group" aria-label="Ticket types">
                {layout.sections.map((section, i) => {
                  const active = focusSection === i;
                  return (
                    <button
                      key={section.id}
                      type="button"
                      aria-pressed={pinnedSection === i}
                      onMouseEnter={() => setHoverSection(i)}
                      onMouseLeave={() => setHoverSection(null)}
                      onFocus={() => setHoverSection(i)}
                      onBlur={() => setHoverSection(null)}
                      onClick={() => setPinnedSection((p) => (p === i ? null : i))}
                      className={`group relative flex items-center gap-3 overflow-hidden rounded-xl border bg-ink-900/60 px-3 py-2.5 text-left transition-colors ${active ? "border-transparent" : "border-ink-700 hover:border-ink-500"}`}
                      style={active ? { boxShadow: `inset 0 0 0 2px ${section.colorHex}` } : undefined}
                    >
                      <span className="absolute inset-y-0 left-0 w-1" style={{ background: section.colorHex }} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-semibold">{section.name}</span>
                        <span className="block text-xs text-ink-400">{freeCounts[i] === 0 ? "Sold out" : `${freeCounts[i]?.toLocaleString("en-IN")} left`}</span>
                      </span>
                      <span className="font-display text-base font-semibold tabular-nums">{formatMinor(section.priceMinor)}</span>
                    </button>
                  );
                })}
              </div>
              {view === "map" ? (
                <SeatCanvas layout={layout} status={status} selected={picked} mine={mine} focusSection={focusSection} isClickable={isClickable} onSeatClick={toggleSeat} />
              ) : (
                <SeatList layout={layout} status={status} selected={picked} mine={mine} isClickable={isClickable} onSeatClick={toggleSeat} />
              )}
              <SeatLegend />
            </div>
          ) : seatmap.isError ? (
            <Notice tone="danger">{errorMessage(seatmap.error)}</Notice>
          ) : (
            <div className="space-y-4">
              <div className="grid gap-2 sm:grid-cols-3">
                {[0, 1, 2].map((i) => (
                  <Skeleton key={i} className="h-14 rounded-xl" />
                ))}
              </div>
              <Skeleton className="h-[420px] rounded-xl" />
            </div>
          )}
        </section>

        <aside className="space-y-4 lg:sticky lg:top-20 lg:self-start">
          <div className="card overflow-hidden">
            <div className="flex items-center justify-between gap-3 px-5 pt-5">
              <h2 className="font-display text-lg font-semibold">Your selection</h2>
              <span className="rounded-full bg-ink-800 px-2.5 py-0.5 text-xs font-semibold text-ink-300 tabular-nums ring-1 ring-ink-700">
                {selectedSeats.length}/{MAX_SEATS}
              </span>
            </div>
            {selectedSeats.length === 0 ? (
              <div className="mx-5 mt-4 flex flex-col items-center gap-2 rounded-xl border border-dashed border-ink-700 px-4 py-6 text-center">
                <Ticket className="size-6 -rotate-12 text-ink-500" />
                <p className="text-sm text-ink-400">{myHold ? "Finish or release your current hold to pick different seats." : "Tap seats on the map to add them here."}</p>
              </div>
            ) : (
              <ul className="mt-4 space-y-2 px-5">
                {selectedSeats.map((seat) => {
                  const section = layout?.sections[seat.sectionIdx];
                  return (
                    <li key={seat.seatId} className="flex animate-rise items-center gap-3 rounded-xl bg-ink-900/70 py-2 pr-2 pl-3 ring-1 ring-ink-700">
                      <span className="h-8 w-1 rounded-full" style={{ background: section?.colorHex }} />
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm font-semibold">
                          Row {seat.row}, seat {seat.number}
                        </span>
                        <span className="block truncate text-xs text-ink-400">{section?.name}</span>
                      </span>
                      <span className="text-sm text-ink-200 tabular-nums">{formatMinor(section?.priceMinor ?? 0)}</span>
                      <button onClick={() => toggleSeat(index.get(seat.seatId)!)} className="rounded-lg p-1 text-ink-400 hover:bg-ink-700 hover:text-ink-100" aria-label={`Remove ${seat.label}`}>
                        <X className="size-3.5" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            <div className="tear-line mx-5 mt-5" />
            <div className="space-y-4 p-5">
              <div className="flex items-baseline justify-between">
                <span className="text-sm text-ink-300">Total</span>
                <span className="font-display text-2xl font-semibold tabular-nums">{formatMinor(total)}</span>
              </div>
              <Button className="w-full py-3" disabled={picked.size === 0 || !salesOpen || Boolean(myHold)} busy={hold.isPending && hold.variables?.kind === "seats"} onClick={submitSelection}>
                {user ? (picked.size > 0 ? `Hold ${picked.size} seat${picked.size === 1 ? "" : "s"}` : "Hold seats") : "Sign in to book"}
              </Button>
            </div>
          </div>

          <div className="card p-5">
            <h2 className="flex items-center gap-2 font-display text-lg font-semibold">
              <span className="grid size-7 place-items-center rounded-lg bg-brand-400/10 text-brand-300 ring-1 ring-brand-400/25">
                <Wand2 className="size-3.5" />
              </span>
              Best available
            </h2>
            <p className="mt-2 text-sm text-ink-400">We'll find seats together, as close to the front and centre as we can.</p>
            <div className="mt-4 flex items-center gap-3">
              <div className="flex items-center rounded-xl border border-ink-600 bg-ink-900/60">
                <button className="p-2.5 text-ink-300 hover:text-ink-100 disabled:opacity-40" onClick={() => setQuantity((q) => Math.max(1, q - 1))} disabled={quantity <= 1} aria-label="Fewer seats">
                  <Minus className="size-4" />
                </button>
                <span className="w-7 text-center font-display text-lg font-semibold tabular-nums" aria-live="polite">
                  {quantity}
                </span>
                <button className="p-2.5 text-ink-300 hover:text-ink-100 disabled:opacity-40" onClick={() => setQuantity((q) => Math.min(MAX_SEATS, q + 1))} disabled={quantity >= MAX_SEATS} aria-label="More seats">
                  <Plus className="size-4" />
                </button>
              </div>
              <Button
                variant="secondary"
                className="flex-1"
                disabled={!salesOpen || Boolean(myHold)}
                busy={hold.isPending && hold.variables?.kind === "best"}
                onClick={() => (user ? hold.mutate({ kind: "best", quantity }) : goToLogin())}
              >
                Find {quantity} seat{quantity === 1 ? "" : "s"}
              </Button>
            </div>
          </div>

          <p className="px-1 text-xs leading-relaxed text-ink-400">
            Holding seats reserves them for you alone for a few minutes while you pay. If you leave, they return to the map automatically. Everyone sees the same live map.
          </p>
        </aside>
      </div>

      {picked.size > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-30 border-t border-ink-700 bg-ink-900/95 p-3 backdrop-blur lg:hidden">
          <div className="mx-auto flex max-w-6xl items-center gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold">
                {picked.size} seat{picked.size === 1 ? "" : "s"}, <span className="tabular-nums">{formatMinor(total)}</span>
              </p>
              <p className="truncate text-xs text-ink-400">{selectedSeats.map((s) => s.label).join(", ")}</p>
            </div>
            <Button busy={hold.isPending} disabled={!salesOpen} onClick={submitSelection}>
              Hold seats
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function MetaChip({ icon, title, children }: { icon: React.ReactNode; title?: string; children: React.ReactNode }) {
  return (
    <span title={title} className="inline-flex items-center gap-1.5 rounded-full bg-white/8 px-3 py-1 text-ink-100 ring-1 ring-white/10 backdrop-blur [&>svg]:text-brand-300">
      {icon}
      {children}
    </span>
  );
}

function SalesCountdown({ remaining, opensAt }: { remaining: number; opensAt: string }) {
  const total = Math.max(0, Math.floor(remaining / 1000));
  const parts: Array<[string, number]> = [
    ["days", Math.floor(total / 86_400)],
    ["hours", Math.floor((total % 86_400) / 3600)],
    ["min", Math.floor((total % 3600) / 60)],
    ["sec", total % 60],
  ];
  return (
    <section className="card flex flex-col gap-4 p-5 sm:flex-row sm:items-center" role="timer" aria-label={`Sales open at ${formatDateTime(opensAt)}`}>
      <div className="flex-1">
        <p className="eyebrow text-brand-300">Sales open soon</p>
        <p className="mt-1 text-sm text-ink-300">The map is live already: seats unlock for everyone at {formatDateTime(opensAt)}. No queue-jumping, no refresh needed.</p>
      </div>
      <div className="flex gap-2" aria-hidden>
        {parts.map(([label, value]) => (
          <div key={label} className="w-16 rounded-xl bg-ink-900 py-2 text-center ring-1 ring-ink-700">
            <p className="font-display text-2xl font-semibold tabular-nums">{String(value).padStart(2, "0")}</p>
            <p className="text-[10px] tracking-wider text-ink-400 uppercase">{label}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

function ShowSkeleton() {
  return (
    <div className="space-y-6" role="status">
      <span className="sr-only">Loading show</span>
      <Skeleton className="h-5 w-24" />
      <Skeleton className="h-72 rounded-[2rem]" />
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        <Skeleton className="h-[520px] rounded-2xl" />
        <Skeleton className="h-72 rounded-2xl" />
      </div>
    </div>
  );
}
