import type { SeatMapResponse, SeatStatusResponse, SeatUpdate } from "@ticketforge/shared";
import { useCallback, useEffect, useMemo, useReducer, useRef, useSyncExternalStore } from "react";
import { api } from "./api";
import { seatSocket } from "./socket";

interface State {
  /** dataUpdatedAt of the snapshot this state was built from. */
  source: number;
  status: string;
  /** Highest seat_inventory.version applied per seat index. */
  versions: ReadonlyMap<number, number>;
}

type Action =
  | { type: "snapshot"; source: number; status: string }
  | { type: "resync"; status: string }
  | { type: "deltas"; updates: SeatUpdate[]; index: ReadonlyMap<string, number> };

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case "snapshot":
      return { source: action.source, status: action.status, versions: new Map() };
    case "resync":
      return { ...state, status: action.status };
    case "deltas": {
      const chars = state.status.split("");
      const versions = new Map(state.versions);
      for (const [seatId, seat, version] of action.updates) {
        const i = action.index.get(seatId);
        // A delta older than one already applied (a retry arriving late) never flips a seat back.
        if (i === undefined || version < (versions.get(i) ?? -1)) continue;
        versions.set(i, version);
        chars[i] = seat;
      }
      return { ...state, status: chars.join(""), versions };
    }
  }
}

/**
 * The live status string for one schedule: the snapshot from the seat-map query, kept current by
 * WebSocket deltas, and re-fetched from the status endpoint after any gap (reconnect, skipped
 * sequence number, server hint) and once right after subscribing, to close the window between
 * loading the snapshot and the subscription going live.
 */
export function useLiveSeatStatus(scheduleId: string, snapshot: SeatMapResponse | undefined, snapshotAt: number, onUpdates?: (updates: SeatUpdate[]) => void) {
  const [state, dispatch] = useReducer(reducer, { source: 0, status: "", versions: new Map() });
  // A fresh snapshot replaces local state. Adjusting state while rendering when an input changes is
  // React's recommended alternative to a synchronising effect.
  if (snapshot && state.source !== snapshotAt) dispatch({ type: "snapshot", source: snapshotAt, status: snapshot.status });

  const layout = snapshot?.layout;
  const index = useMemo(() => new Map(layout?.seats.map((s, i) => [s.seatId, i]) ?? []), [layout]);
  const onUpdatesRef = useRef(onUpdates);
  useEffect(() => {
    onUpdatesRef.current = onUpdates;
  });

  const resync = useCallback(async () => {
    try {
      const fresh = await api<SeatStatusResponse>(`/schedules/${scheduleId}/seatmap/status`);
      dispatch({ type: "resync", status: fresh.status });
    } catch {
      // The next delta, reconnect or poll tries again.
    }
  }, [scheduleId]);

  useEffect(() => {
    if (!layout) return;
    const unsubscribe = seatSocket.subscribe(scheduleId, {
      onUpdates: (updates) => {
        dispatch({ type: "deltas", updates, index });
        onUpdatesRef.current?.(updates);
      },
      onResync: () => void resync(),
    });
    void resync();
    return unsubscribe;
  }, [layout, scheduleId, index, resync]);

  const live = useSyncExternalStore(seatSocket.subscribeConnection, seatSocket.getConnected, () => false);
  return { status: state.status, index, live, resync };
}
