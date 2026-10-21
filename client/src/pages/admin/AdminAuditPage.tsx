import type { AuditEntry, Page } from "@ticketforge/shared";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Button, Notice, Spinner } from "../../components/ui";
import { api, errorMessage } from "../../lib/api";
import { formatDateTime } from "../../lib/format";

export function AdminAuditPage() {
  const log = useInfiniteQuery({
    queryKey: ["admin", "audit"],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => api<Page<AuditEntry>>(`/admin/audit-log?limit=50${pageParam ? `&cursor=${pageParam}` : ""}`),
    getNextPageParam: (last) => last.nextCursor,
  });
  if (log.isPending) return <Spinner />;
  if (log.isError) return <Notice tone="danger">{errorMessage(log.error)}</Notice>;
  const entries = log.data.pages.flatMap((p) => p.items);

  return (
    <div className="space-y-4">
      <Notice tone="info">Append-only: a database trigger rejects every UPDATE and DELETE on this table, so a compromised application cannot rewrite what it did.</Notice>
      <div className="card divide-y divide-ink-800">
        {entries.map((e) => (
          <details key={e.id} className="group px-4 py-3">
            <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-4 gap-y-1 text-sm">
              <span className="w-40 shrink-0 text-xs text-ink-400">{formatDateTime(e.createdAt)}</span>
              <span className="font-mono text-xs font-semibold text-brand-300">{e.action}</span>
              <span className="text-ink-300">
                {e.entityType} #{e.entityId}
              </span>
              <span className="ml-auto text-xs text-ink-400">{e.actor ?? "system"}</span>
            </summary>
            <pre className="mt-3 overflow-x-auto rounded-lg bg-ink-950 p-3 text-xs text-ink-300">{JSON.stringify({ before: e.before, after: e.after, ip: e.ipAddress }, null, 2)}</pre>
          </details>
        ))}
      </div>
      {log.hasNextPage && (
        <Button variant="secondary" busy={log.isFetchingNextPage} onClick={() => void log.fetchNextPage()}>
          Older entries
        </Button>
      )}
    </div>
  );
}
