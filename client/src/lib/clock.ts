import { useEffect, useState } from "react";

/**
 * Device clocks are routinely minutes off. A countdown computed from the phone's clock shows
 * "2:30 left" on a hold that has already expired. Every hold response carries serverTime; the offset
 * is computed once and every countdown renders against the server's clock.
 */
let offsetMs = 0;

export function syncServerClock(serverTime: string, requestStartedAt = Date.now()) {
  // Assume the server stamped the response halfway through the round trip.
  const midpoint = (requestStartedAt + Date.now()) / 2;
  offsetMs = new Date(serverTime).getTime() - midpoint;
}

export function serverNow() {
  return Date.now() + offsetMs;
}

/** Milliseconds until `iso` on the server clock, re-rendering every `tickMs`. */
export function useRemaining(iso: string | null | undefined, tickMs = 250): number | null {
  const [now, setNow] = useState(serverNow);
  useEffect(() => {
    if (!iso) return;
    const id = setInterval(() => setNow(serverNow()), tickMs);
    return () => clearInterval(id);
  }, [iso, tickMs]);
  return iso ? new Date(iso).getTime() - now : null;
}
