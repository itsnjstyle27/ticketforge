import type { AdminScheduleRow } from "@ticketforge/shared";
import { useQuery } from "@tanstack/react-query";
import { Armchair, CalendarRange, IndianRupee } from "lucide-react";
import { Link } from "react-router";
import { Badge, Notice, Spinner, Stat } from "../../components/ui";
import { api, errorMessage } from "../../lib/api";
import { formatDateTime, formatMinor } from "../../lib/format";

export function AdminOverviewPage() {
  const schedules = useQuery({ queryKey: ["admin", "schedules"], queryFn: () => api<{ items: AdminScheduleRow[] }>("/admin/schedules"), refetchInterval: 10_000 });
  if (schedules.isPending) return <Spinner />;
  if (schedules.isError) return <Notice tone="danger">{errorMessage(schedules.error)}</Notice>;
  const rows = schedules.data.items;
  const revenue = rows.reduce((s, r) => s + r.revenueMinor, 0);
  const sold = rows.reduce((s, r) => s + r.soldSeats, 0);
  const capacity = rows.reduce((s, r) => s + r.totalSeats, 0);

  return (
    <div className="space-y-6">
      <div className="grid gap-4 sm:grid-cols-3">
        <Stat label="Revenue (sold seats)" value={formatMinor(revenue)} icon={<IndianRupee />} />
        <Stat label="Seats sold" value={sold.toLocaleString("en-IN")} hint={`of ${capacity.toLocaleString("en-IN")} published`} icon={<Armchair />} />
        <Stat label="Shows" value={rows.length} hint={`${rows.filter((r) => r.status === "DRAFT").length} drafts`} icon={<CalendarRange />} />
      </div>
      <div className="card overflow-x-auto">
        <table className="w-full min-w-[720px] text-sm">
          <thead className="bg-ink-900/40 text-left text-xs tracking-wide text-ink-400 uppercase">
            <tr className="border-b border-ink-700">
              <th className="px-4 py-3 font-medium">Show</th>
              <th className="px-4 py-3 font-medium">When</th>
              <th className="px-4 py-3 font-medium">Status</th>
              <th className="px-4 py-3 text-right font-medium">Sold</th>
              <th className="px-4 py-3 text-right font-medium">Revenue</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.scheduleId} className="border-b border-ink-800 last:border-0 hover:bg-ink-800/50">
                <td className="px-4 py-3">
                  <Link to={`/admin/schedules/${r.scheduleId}`} className="font-medium hover:text-brand-300">
                    {r.title}
                  </Link>
                  <p className="text-xs text-ink-400">
                    {r.venue}, {r.city}
                  </p>
                </td>
                <td className="px-4 py-3 text-ink-300">{formatDateTime(r.startsAt)}</td>
                <td className="px-4 py-3">
                  <Badge tone={r.status === "ON_SALE" ? "success" : r.status === "DRAFT" ? "warning" : "neutral"}>{r.status.replace("_", " ")}</Badge>
                </td>
                <td className="px-4 py-3 text-right tabular-nums">
                  {r.soldSeats}
                  <span className="text-ink-400">/{r.totalSeats}</span>
                  <div className="mt-1.5 ml-auto h-1.5 w-24 overflow-hidden rounded-full bg-ink-700">
                    <div className="h-full rounded-full bg-gradient-to-r from-brand-400 to-ember-500" style={{ width: `${r.totalSeats ? (r.soldSeats / r.totalSeats) * 100 : 0}%` }} />
                  </div>
                </td>
                <td className="px-4 py-3 text-right font-medium tabular-nums">{formatMinor(r.revenueMinor)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
