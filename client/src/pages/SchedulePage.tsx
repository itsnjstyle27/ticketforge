import type { HoldView, ScheduleDetail, SeatMapResponse, SeatUpdate } from "@ticketforge/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, CalendarDays, Clock, LayoutGrid, List, MapPin, Minus, Plus, Radio, Wand2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { SeatCanvas } from "../components/seatmap/SeatCanvas";
import { SeatLegend, SeatList } from "../components/seatmap/SeatList";
import { Badge, Button, Notice, Spinner, toast } from "../components/ui";
import { ApiError, api, errorMessage, newIdempotencyKey } from "../lib/api";
import { useAuth } from "../lib/auth";
import { categoryOf } from "../lib/categories";
import { syncServerClock, useRemaining } from "../lib/clock";
import { formatDate, formatDateTime, formatDuration, formatMinor, formatTime } from "../lib/format";
import { useLiveSeatStatus } from "../lib/live-status";
import { NotFoundPage } from "./NotFoundPage";

const MAX_SEATS = 8;

type HoldRequest = { kind: "seats"; seatIds: string[] } | { kind: "best"; quantity: number };

export function SchedulePage() {
  const { scheduleId = "" } = useParams();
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
  const myHold = seatmap.data?.myHold ?? null;
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [view, setView] = useState<"map" | "list">("map");
  const [quantity, setQuantity] = useState(2);
  const mine = useMemo(() => new Set(myHold?.seats.map((s) => s.seatId) ?? []), [myHold]);

  // A seat someone else grabs while it sits in your selection leaves the selection, with a note.
  // Handled where the change arrives (the socket callback), not by an effect watching state.
  const selectedRef = useRef(selected);
  useEffect(() => {
    selectedRef.current = selected;
  }, [selected]);
  const onSeatUpdates = (updates: SeatUpdate[]) => {
    const taken = updates.filter(([id, state]) => state !== "A" && selectedRef.current.has(id)).map(([id]) => id);
    if (taken.length === 0) return;
    setSelected((prev) => new Set([...prev].filter((id) => !taken.includes(id))));
    const labels = taken.map((id) => layout?.seats.find((s) => s.seatId === id)?.label).filter(Boolean);
    toast.warning(`${labels.join(", ")} ${labels.length === 1 ? "was" : "were"} just taken by someone else.`);
  };
  const { status, index, live, resync } = useLiveSeatStatus(scheduleId, seatmap.data, seatmap.dataUpdatedAt, onSeatUpdates);

  const salesRemaining = useRemaining(detail.data?.salesOpenAt, 500);
  const holdRemaining = useRemaining(myHold?.expiresAt);
  const salesOpen = salesRemaining !== null && salesRemaining <= 0;

  const isClickable = useCallback(
    (i: number) => salesOpen && !myHold && status[i] === "A" && !mine.has(layout?.seats[i]?.seatId ?? ""),
    [salesOpen, myHold, status, mine, layout],
  );

  const toggleSeat = useCallback(
    (i: number) => {
      const id = layout?.seats[i]?.seatId;
      if (!id) return;
      setSelected((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else if (next.size >= MAX_SEATS) {
          toast.info(`You can pick up to ${MAX_SEATS} seats at a time.`);
          return prev;
        } else next.add(id);
        return next;
      });
    },
    [layout],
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
  if (!detail.data) return <Spinner label="Loading show" />;

  const show = detail.data;
  const category = categoryOf(show.event.category);
  const selectedSeats = layout ? [...selected].filter((id) => status[index.get(id) ?? -1] === "A").map((id) => layout.seats[index.get(id)!]!) : [];
  const total = selectedSeats.reduce((sum, s) => sum + (layout?.sections[s.sectionIdx]?.priceMinor ?? 0), 0);
  const freeCount = [...status].filter((c) => c === "A").length;
  const submitSelection = () => (user ? hold.mutate({ kind: "seats", seatIds: selectedSeats.map((s) => s.seatId) }) : goToLogin());

  return (
    <div className="space-y-6 pb-24 lg:pb-0">
      <Link to="/" className="inline-flex items-center gap-1.5 text-sm text-ink-300 hover:text-ink-100">
        <ArrowLeft className="size-4" /> All events
      </Link>

      <header className="card overflow-hidden">
        <div className={`relative h-24 bg-gradient-to-br sm:h-32 ${category.gradient}`}>
          <div className="absolute inset-0 bg-[radial-gradient(circle_at_85%_30%,rgba(255,255,255,0.25),transparent_50%)]" />
          <div className="absolute right-6 bottom-4 text-white/80">{category.icon("size-14")}</div>
        </div>
        <div className="grid gap-5 p-5 sm:p-6 md:grid-cols-[1fr_auto]">
          <div className="space-y-3">
            <Badge tone="brand">{category.label}</Badge>
            <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">{show.event.title}</h1>
            <div className="flex flex-wrap gap-x-5 gap-y-1.5 text-sm text-ink-300">
              <span className="inline-flex items-center gap-1.5">
                <CalendarDays className="size-4" /> {formatDate(show.startsAt, { weekday: "long", day: "numeric", month: "long" })}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <Clock className="size-4" /> {formatTime(show.startsAt)}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <MapPin className="size-4" /> {show.venue.name}, {show.venue.city}
              </span>
            </div>
            <p className="max-w-3xl text-sm leading-relaxed whitespace-pre-line text-ink-300">{show.event.description}</p>
          </div>
          {show.otherSchedules.length > 0 && (
            <div className="md:w-56">
              <p className="label">Other dates</p>
              <div className="flex flex-wrap gap-2 md:flex-col">
                {show.otherSchedules.map((o) => (
                  <Link key={o.scheduleId} to={`/shows/${o.scheduleId}`} className="rounded-xl border border-ink-600 px-3 py-2 text-sm hover:border-brand-400">
                    <span className="font-semibold">{formatDate(o.startsAt)}</span>
                    <span className="text-ink-400"> · {o.city}</span>
                  </Link>
                ))}
              </div>
            </div>
          )}
        </div>
      </header>

      {!salesOpen && salesRemaining !== null && (
        <Notice tone="info" title={`Sales open in ${formatDuration(salesRemaining)}`}>
          The map is live already: seats unlock for everyone at {formatDateTime(show.salesOpenAt)}. No queue-jumping, no refresh needed.
        </Notice>
      )}
      {myHold && holdRemaining !== null && holdRemaining > 0 && (
        <Notice
          tone="success"
          title={`You're holding ${myHold.seats.length} seat${myHold.seats.length === 1 ? "" : "s"} · ${formatDuration(holdRemaining)} left`}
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

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_330px]">
        <section className="card min-w-0 p-4 sm:p-5" aria-label="Seat selection">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-semibold">Choose your seats</h2>
              <p className="text-xs text-ink-400">{layout ? `${freeCount.toLocaleString("en-IN")} of ${layout.seats.length.toLocaleString("en-IN")} available` : " "}</p>
            </div>
            <div className="flex items-center gap-2">
              <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ${live ? "bg-emerald-500/15 text-emerald-300" : "bg-ink-700 text-ink-300"}`} title={live ? "Receiving live updates" : "Reconnecting"}>
                <Radio className={`size-3 ${live ? "animate-pulse" : ""}`} /> {live ? "Live" : "Connecting"}
              </span>
              <div className="flex rounded-lg border border-ink-600 p-0.5" role="group" aria-label="View">
                <button onClick={() => setView("map")} aria-pressed={view === "map"} className={`rounded-md px-2 py-1 ${view === "map" ? "bg-ink-700 text-ink-100" : "text-ink-400"}`} title="Map view">
                  <LayoutGrid className="size-4" />
                  <span className="sr-only">Map view</span>
                </button>
                <button onClick={() => setView("list")} aria-pressed={view === "list"} className={`rounded-md px-2 py-1 ${view === "list" ? "bg-ink-700 text-ink-100" : "text-ink-400"}`} title="Accessible list view">
                  <List className="size-4" />
                  <span className="sr-only">Accessible list view</span>
                </button>
              </div>
            </div>
          </div>
          {layout ? (
            <div className="space-y-4">
              <SeatLegend sections={layout.sections} />
              {view === "map" ? (
                <SeatCanvas layout={layout} status={status} selected={selected} mine={mine} isClickable={isClickable} onSeatClick={toggleSeat} />
              ) : (
                <SeatList layout={layout} status={status} selected={selected} mine={mine} isClickable={isClickable} onSeatClick={toggleSeat} />
              )}
            </div>
          ) : seatmap.isError ? (
            <Notice tone="danger">{errorMessage(seatmap.error)}</Notice>
          ) : (
            <Spinner label="Loading seat map" />
          )}
        </section>

        <aside className="space-y-4 lg:sticky lg:top-20 lg:self-start">
          <div className="card p-5">
            <h2 className="font-semibold">Your selection</h2>
            {selectedSeats.length === 0 ? (
              <p className="mt-2 text-sm text-ink-400">{myHold ? "Finish or release your current hold to pick different seats." : "Tap seats on the map. Up to 8 at a time."}</p>
            ) : (
              <ul className="mt-3 space-y-2">
                {selectedSeats.map((seat) => (
                  <li key={seat.seatId} className="flex items-center justify-between gap-2 text-sm">
                    <span className="flex items-center gap-2">
                      <span className="size-2.5 rounded-sm" style={{ background: layout?.sections[seat.sectionIdx]?.colorHex }} />
                      {seat.label}
                    </span>
                    <span className="flex items-center gap-2 tabular-nums text-ink-300">
                      {formatMinor(layout?.sections[seat.sectionIdx]?.priceMinor ?? 0)}
                      <button onClick={() => toggleSeat(index.get(seat.seatId)!)} className="rounded p-0.5 text-ink-400 hover:text-ink-100" aria-label={`Remove ${seat.label}`}>
                        <X className="size-3.5" />
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <div className="mt-4 flex items-center justify-between border-t border-ink-700 pt-4">
              <span className="text-sm text-ink-300">Total</span>
              <span className="text-lg font-bold tabular-nums">{formatMinor(total)}</span>
            </div>
            <Button className="mt-4 w-full" disabled={selected.size === 0 || !salesOpen || Boolean(myHold)} busy={hold.isPending && hold.variables?.kind === "seats"} onClick={submitSelection}>
              {user ? `Hold ${selected.size || ""} seat${selected.size === 1 ? "" : "s"}` : "Sign in to book"}
            </Button>
          </div>

          <div className="card p-5">
            <h2 className="flex items-center gap-2 font-semibold">
              <Wand2 className="size-4 text-brand-300" /> Best available
            </h2>
            <p className="mt-1 text-sm text-ink-400">We'll find seats together, as close to the front and centre as we can.</p>
            <div className="mt-3 flex items-center gap-3">
              <div className="flex items-center rounded-xl border border-ink-600">
                <button className="p-2 text-ink-300 hover:text-ink-100 disabled:opacity-40" onClick={() => setQuantity((q) => Math.max(1, q - 1))} disabled={quantity <= 1} aria-label="Fewer seats">
                  <Minus className="size-4" />
                </button>
                <span className="w-8 text-center font-semibold tabular-nums" aria-live="polite">
                  {quantity}
                </span>
                <button className="p-2 text-ink-300 hover:text-ink-100 disabled:opacity-40" onClick={() => setQuantity((q) => Math.min(MAX_SEATS, q + 1))} disabled={quantity >= MAX_SEATS} aria-label="More seats">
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
                Find {quantity} seats
              </Button>
            </div>
          </div>

          <div className="rounded-2xl border border-dashed border-ink-700 p-4 text-xs leading-relaxed text-ink-400">
            Holding seats reserves them for you alone for a few minutes while you pay. If you leave, they return to the map automatically. Everyone sees the same live map.
          </div>
        </aside>
      </div>

      {selected.size > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-30 border-t border-ink-700 bg-ink-900/95 p-3 backdrop-blur lg:hidden">
          <div className="mx-auto flex max-w-6xl items-center gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold">
                {selected.size} seat{selected.size === 1 ? "" : "s"} · {formatMinor(total)}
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
