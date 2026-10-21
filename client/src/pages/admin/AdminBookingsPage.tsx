import type { AdminBookingRow } from "@ticketforge/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { useDeferredValue, useState } from "react";
import { BookingStatusBadge } from "../../components/BookingStatus";
import { Button, Modal, Notice, Spinner, toast } from "../../components/ui";
import { api, errorMessage } from "../../lib/api";
import { formatDateTime, formatMinor } from "../../lib/format";

export function AdminBookingsPage() {
  const queryClient = useQueryClient();
  const [q, setQ] = useState("");
  const term = useDeferredValue(q.trim());
  const [target, setTarget] = useState<AdminBookingRow | null>(null);
  const [reason, setReason] = useState("");

  const bookings = useQuery({ queryKey: ["admin", "bookings", term], queryFn: () => api<{ items: AdminBookingRow[] }>(`/admin/bookings${term ? `?q=${encodeURIComponent(term)}` : ""}`) });
  const cancel = useMutation({
    mutationFn: () => api<{ refundMinor: number }>(`/admin/bookings/${target!.id}/cancel`, { method: "POST", body: { reason } }),
    onSuccess: (r) => {
      toast.success(`Cancelled ${target?.reference}; refunding ${formatMinor(r.refundMinor)}.`);
      setTarget(null);
      setReason("");
      void queryClient.invalidateQueries({ queryKey: ["admin", "bookings"] });
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  return (
    <div className="space-y-4">
      <label className="relative block max-w-md">
        <span className="sr-only">Search bookings</span>
        <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-ink-400" />
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Reference (TF-...) or customer email" className="input pl-10" />
      </label>
      {bookings.isPending ? (
        <Spinner />
      ) : bookings.isError ? (
        <Notice tone="danger">{errorMessage(bookings.error)}</Notice>
      ) : (
        <div className="card overflow-x-auto">
          <table className="w-full min-w-[760px] text-sm">
            <thead className="text-left text-xs tracking-wide text-ink-400 uppercase">
              <tr className="border-b border-ink-700">
                <th className="px-4 py-3 font-medium">Reference</th>
                <th className="px-4 py-3 font-medium">Customer</th>
                <th className="px-4 py-3 font-medium">Show</th>
                <th className="px-4 py-3 font-medium">Status</th>
                <th className="px-4 py-3 text-right font-medium">Total</th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody>
              {bookings.data.items.map((b) => (
                <tr key={b.id} className="border-b border-ink-800 last:border-0">
                  <td className="px-4 py-3 font-mono text-xs">{b.reference}</td>
                  <td className="px-4 py-3">
                    <p>{b.customer.name}</p>
                    <p className="text-xs text-ink-400">{b.customer.email}</p>
                  </td>
                  <td className="px-4 py-3">
                    <p className="max-w-56 truncate">{b.eventTitle}</p>
                    <p className="text-xs text-ink-400">
                      {formatDateTime(b.startsAt)} · {b.seatCount} seats
                    </p>
                  </td>
                  <td className="px-4 py-3">
                    <BookingStatusBadge status={b.status} />
                  </td>
                  <td className="px-4 py-3 text-right tabular-nums">{formatMinor(b.totalMinor)}</td>
                  <td className="px-4 py-3 text-right">
                    {b.status === "CONFIRMED" && (
                      <Button variant="danger" className="px-2.5 py-1 text-xs" onClick={() => setTarget(b)}>
                        Cancel
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
              {bookings.data.items.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-ink-400">
                    No bookings found.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      <Modal open={target !== null} onClose={() => setTarget(null)} title={`Cancel ${target?.reference ?? ""}`}>
        <div className="space-y-4 text-sm">
          <p className="text-ink-300">Support cancellations override the refund window and refund the full {formatMinor(target?.totalMinor ?? 0)}. The reason is written to the audit log.</p>
          <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason" autoFocus />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setTarget(null)}>
              Back
            </Button>
            <Button variant="danger" disabled={reason.trim().length < 3} busy={cancel.isPending} onClick={() => cancel.mutate()}>
              Cancel and refund in full
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
