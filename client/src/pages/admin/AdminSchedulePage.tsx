import type { ScheduleDashboard, SeatMapResponse } from "@ticketforge/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, ArrowLeft, Ban, IndianRupee, Undo2 } from "lucide-react";
import { useState } from "react";
import { Link, useParams } from "react-router";
import { SeatCanvas } from "../../components/seatmap/SeatCanvas";
import { Badge, Button, Notice, Spinner, Stat, toast } from "../../components/ui";
import { api, errorMessage } from "../../lib/api";
import { useRemaining } from "../../lib/clock";
import { formatDateTime, formatDuration, formatMinor } from "../../lib/format";
import { useLiveSeatStatus } from "../../lib/live-status";

const NONE: ReadonlySet<string> = new Set();

const SEAT_STATES = [
  { key: "sold", label: "Sold", color: "bg-brand-400" },
  { key: "held", label: "On hold", color: "bg-sky-400" },
  { key: "available", label: "Available", color: "bg-ink-500" },
  { key: "blocked", label: "Blocked", color: "bg-red-400/70" },
] as const;

/** Where every seat is right now, as one stacked bar. */
function SeatStateBar({ seats }: { seats: ScheduleDashboard["seats"] }) {
  const total = Math.max(seats.total, 1);
  return (
    <section className="card space-y-4 p-5" aria-label="Seat states">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="font-display text-lg font-semibold">Seat inventory</h3>
        <p className="text-sm text-ink-400">
          <span className="font-semibold text-ink-100 tabular-nums">{Math.round((seats.sold / total) * 100)}%</span> sold of {seats.total.toLocaleString("en-IN")}
        </p>
      </div>
      <div className="flex h-3 overflow-hidden rounded-full bg-ink-800">
        {SEAT_STATES.map(({ key, color }) => (
          <div key={key} className={`${color} h-full transition-[width] duration-500`} style={{ width: `${(seats[key] / total) * 100}%` }} />
        ))}
      </div>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {SEAT_STATES.map(({ key, label, color }) => (
          <div key={key} className="flex items-center gap-2.5">
            <span className={`size-2.5 rounded-full ${color}`} />
            <div>
              <dt className="text-xs text-ink-400">{label}</dt>
              <dd className="font-display text-lg leading-tight font-semibold tabular-nums">{seats[key].toLocaleString("en-IN")}</dd>
            </div>
          </div>
        ))}
      </dl>
    </section>
  );
}

function HoldCountdown({ expiresAt }: { expiresAt: string }) {
  const remaining = useRemaining(expiresAt, 1000);
  return <span className="tabular-nums">{formatDuration(remaining ?? 0)}</span>;
}

export function AdminSchedulePage() {
  const { scheduleId = "" } = useParams();
  const queryClient = useQueryClient();
  const [marked, setMarked] = useState<Set<string>>(() => new Set());
  const [reason, setReason] = useState("");

  const dashboard = useQuery({ queryKey: ["admin", "dashboard", scheduleId], queryFn: () => api<ScheduleDashboard>(`/admin/schedules/${scheduleId}/dashboard`), refetchInterval: 3000 });
  const seatmap = useQuery({ queryKey: ["admin", "seatmap", scheduleId], queryFn: () => api<SeatMapResponse>(`/schedules/${scheduleId}/seatmap`), staleTime: Infinity });
  const { status, index, resync } = useLiveSeatStatus(scheduleId, seatmap.data, seatmap.dataUpdatedAt);
  const layout = seatmap.data?.layout;

  const markedStates = [...marked].map((id) => status[index.get(id) ?? -1]);
  const canBlock = marked.size > 0 && markedStates.every((s) => s === "A");
  const canUnblock = marked.size > 0 && markedStates.every((s) => s === "B");

  const seatOp = useMutation({
    mutationFn: (op: "block" | "unblock") => api(`/admin/schedules/${scheduleId}/seats/${op}`, { method: "POST", body: { seatIds: [...marked], reason } }),
    onSuccess: (_, op) => {
      toast.success(`${marked.size} seat${marked.size === 1 ? "" : "s"} ${op}ed.`);
      setMarked(new Set());
      setReason("");
      void resync();
      void queryClient.invalidateQueries({ queryKey: ["admin", "dashboard", scheduleId] });
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const forceRelease = useMutation({
    mutationFn: (holdId: string) => api<{ released: number }>(`/admin/holds/${holdId}/release`, { method: "POST" }),
    onSuccess: (r) => {
      toast.success(`Released ${r.released} seat${r.released === 1 ? "" : "s"}.`);
      void queryClient.invalidateQueries({ queryKey: ["admin", "dashboard", scheduleId] });
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  if (dashboard.isPending) return <Spinner />;
  if (dashboard.isError) return <Notice tone="danger">{errorMessage(dashboard.error)}</Notice>;
  const d = dashboard.data;
  const conversion = d.lastHour.conversionRate;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <Link to="/admin" className="inline-flex items-center gap-1.5 text-sm text-ink-300 hover:text-ink-100">
            <ArrowLeft className="size-4" /> Shows
          </Link>
          <h2 className="mt-2 font-display text-2xl font-semibold tracking-tight">{d.title}</h2>
          <p className="text-sm text-ink-300">{formatDateTime(d.startsAt)} · refreshes every 3 s</p>
        </div>
        <Link to={`/shows/${scheduleId}`} className="text-sm font-semibold text-brand-300 hover:underline">
          View public page →
        </Link>
      </div>

      {d.counterDrift !== 0 && (
        <Notice tone="danger" title="Counter drift detected">
          sold_seats differs from the inventory by {d.counterDrift}. Some code path changed seat status without updating the counter.
        </Notice>
      )}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]">
        <SeatStateBar seats={d.seats} />
        <Stat label="Revenue" value={formatMinor(d.revenueMinor)} icon={<IndianRupee />} />
        <Stat
          label="Hold conversion (1h)"
          icon={<Activity />}
          value={conversion === null ? "n/a" : `${Math.round(conversion * 100)}%`}
          hint={`${d.lastHour.converted}/${d.lastHour.holds} holds · ${d.lastHour.expired} expired`}
          tone={conversion !== null && d.lastHour.holds >= 5 && conversion < 0.3 ? "bad" : undefined}
        />
      </div>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        <section className="card min-w-0 p-4 sm:p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="font-display text-lg font-semibold">Seat operations</h3>
              <p className="text-xs text-ink-400">Click available seats to block them (house seats, broken seats), or blocked seats to unblock.</p>
            </div>
            {marked.size > 0 && <Badge tone="danger">{marked.size} marked</Badge>}
          </div>
          {layout ? (
            <SeatCanvas
              layout={layout}
              status={status}
              selected={NONE}
              mine={NONE}
              marked={marked}
              isClickable={(i) => status[i] === "A" || status[i] === "B" || marked.has(layout.seats[i]!.seatId)}
              onSeatClick={(i) => {
                const id = layout.seats[i]!.seatId;
                setMarked((prev) => {
                  const next = new Set(prev);
                  if (next.has(id)) next.delete(id);
                  else next.add(id);
                  return next;
                });
              }}
            />
          ) : (
            <Spinner />
          )}
          <div className="mt-4 flex flex-col gap-2 sm:flex-row">
            <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (recorded in the audit log)" className="input flex-1" />
            <Button variant="danger" disabled={!canBlock || reason.trim().length < 3} busy={seatOp.isPending && seatOp.variables === "block"} onClick={() => seatOp.mutate("block")}>
              <Ban className="size-4" /> Block
            </Button>
            <Button variant="secondary" disabled={!canUnblock || reason.trim().length < 3} busy={seatOp.isPending && seatOp.variables === "unblock"} onClick={() => seatOp.mutate("unblock")}>
              <Undo2 className="size-4" /> Unblock
            </Button>
          </div>
        </section>

        <aside className="space-y-4">
          <section className="card p-5">
            <h3 className="mb-3 font-display text-lg font-semibold">Active holds ({d.activeHolds.length})</h3>
            {d.activeHolds.length === 0 ? (
              <p className="text-sm text-ink-400">Nobody is holding seats right now.</p>
            ) : (
              <ul className="space-y-3">
                {d.activeHolds.map((h) => (
                  <li key={h.holdId} className="flex items-center gap-3 text-sm">
                    <div className="min-w-0 flex-1">
                      <p className="truncate">{h.user}</p>
                      <p className="text-xs text-ink-400">
                        {h.seatCount} seat{h.seatCount === 1 ? "" : "s"} · <HoldCountdown expiresAt={h.expiresAt} /> left
                        {h.paymentInFlight && <span className="text-amber-300"> · paying</span>}
                      </p>
                    </div>
                    <Button
                      variant="ghost"
                      className="px-2 py-1 text-xs"
                      disabled={h.paymentInFlight}
                      title={h.paymentInFlight ? "A payment is in flight: releasing would orphan it" : "Force release"}
                      busy={forceRelease.isPending && forceRelease.variables === h.holdId}
                      onClick={() => forceRelease.mutate(h.holdId)}
                    >
                      Release
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section className="card p-5">
            <h3 className="font-display text-lg font-semibold">Most active accounts (1h)</h3>
            <p className="mb-3 text-xs text-ink-400">Holds per account: the scalper signal no error metric shows.</p>
            <ul className="space-y-2 text-sm">
              {d.holdsPerUserTop.map((t) => (
                <li key={t.user} className="flex justify-between gap-2">
                  <span className="truncate text-ink-300">{t.user}</span>
                  <span className="shrink-0 tabular-nums">
                    {t.holds} holds · {t.seats} seats
                  </span>
                </li>
              ))}
              {d.holdsPerUserTop.length === 0 && <li className="text-ink-400">No activity in the last hour.</li>}
            </ul>
          </section>
        </aside>
      </div>
    </div>
  );
}
