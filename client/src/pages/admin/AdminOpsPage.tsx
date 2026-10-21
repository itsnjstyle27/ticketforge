import type { OpsStatus } from "@ticketforge/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Notice, Spinner, Stat, toast } from "../../components/ui";
import { api, errorMessage } from "../../lib/api";
import { formatDateTime } from "../../lib/format";

export function AdminOpsPage() {
  const queryClient = useQueryClient();
  const ops = useQuery({ queryKey: ["admin", "ops"], queryFn: () => api<OpsStatus>("/admin/ops"), refetchInterval: 5000 });
  const retry = useMutation({
    mutationFn: (id: string) => api(`/admin/ops/dead-letters/${id}/retry`, { method: "POST" }),
    onSuccess: () => {
      toast.success("Re-queued.");
      void queryClient.invalidateQueries({ queryKey: ["admin", "ops"] });
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  if (ops.isPending) return <Spinner />;
  if (ops.isError) return <Notice tone="danger">{errorMessage(ops.error)}</Notice>;
  const o = ops.data;
  const workerOk = o.worker.ageSeconds !== null && o.worker.ageSeconds < 45;
  const jobs = (o.worker.info?.jobs ?? {}) as Record<string, { at: string; ok: boolean; ms: number } | null>;

  return (
    <div className="space-y-6">
      {!workerOk && (
        <Notice tone="danger" title="Worker heartbeat is stale">
          Holds still expire correctly (every read treats an expired hold as free), but seat maps lag, emails and refunds queue up. Restart the worker.
        </Notice>
      )}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
        <Stat label="Worker" value={workerOk ? "Healthy" : "Stale"} hint={o.worker.ageSeconds === null ? "never seen" : `beat ${o.worker.ageSeconds}s ago`} tone={workerOk ? "good" : "bad"} />
        <Stat label="Outbox pending" value={o.outbox.pending} hint={o.outbox.oldestPendingAgeSeconds === null ? "drained" : `oldest ${o.outbox.oldestPendingAgeSeconds}s`} />
        <Stat label="Dead letters" value={o.outbox.deadLettered} tone={o.outbox.deadLettered > 0 ? "bad" : undefined} />
        <Stat label="Pending refunds" value={o.pendingRefunds} />
        <Stat label="Cache" value={o.cache.backend === "redis" ? "Redis" : "In-process"} hint={o.cache.healthy ? "reachable" : "down: degraded, still correct"} tone={o.cache.healthy ? undefined : "bad"} />
      </div>

      <section className="card p-5">
        <h2 className="mb-3 font-semibold">Background jobs</h2>
        <div className="grid gap-2 text-sm sm:grid-cols-2">
          {Object.entries(jobs).map(([name, last]) => (
            <div key={name} className="flex items-center justify-between rounded-lg bg-ink-800 px-3 py-2">
              <span className="font-mono text-xs">{name}</span>
              <span className={`text-xs ${last?.ok === false ? "text-red-300" : "text-ink-300"}`}>{last ? `${last.ok ? "ok" : "failed"} · ${last.ms} ms · ${formatDateTime(last.at)}` : "not run yet"}</span>
            </div>
          ))}
          {Object.keys(jobs).length === 0 && <p className="text-ink-400">Waiting for the first heartbeat.</p>}
        </div>
        <p className="mt-3 text-xs text-ink-400">Realtime: {o.realtime.connectedSockets} socket(s) connected to this API node.</p>
      </section>

      <section className="card p-5">
        <h2 className="mb-3 font-semibold">Dead letters</h2>
        {o.deadLetters.length === 0 ? (
          <p className="text-sm text-ink-400">None. Every side effect has been delivered.</p>
        ) : (
          <ul className="space-y-3">
            {o.deadLetters.map((d) => (
              <li key={d.id} className="flex flex-col gap-2 rounded-lg bg-ink-800 p-3 text-sm sm:flex-row sm:items-center">
                <div className="min-w-0 flex-1">
                  <p className="font-mono text-xs font-semibold">
                    #{d.id} {d.eventType} · {d.attempts} attempts
                  </p>
                  <p className="truncate text-xs text-red-300">{d.lastError}</p>
                </div>
                <Button variant="secondary" className="px-3 py-1 text-xs" busy={retry.isPending && retry.variables === d.id} onClick={() => retry.mutate(d.id)}>
                  Retry
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
