/**
 * Seat status, defined once. The same four values appear in the Prisma enum, the packed
 * seat-map string, the WebSocket deltas and the canvas colour lookup; adding a status here is a
 * compile error everywhere that must handle it, not a sold seat silently rendered as available.
 */
export const SEAT_STATUSES = ["AVAILABLE", "HELD", "SOLD", "BLOCKED"] as const;
export type SeatStatus = (typeof SEAT_STATUSES)[number];

/** One character per seat on the wire: a 4,000-seat map is a 4 KB string, not 250 KB of JSON. */
export type SeatStateChar = "A" | "H" | "S" | "B";

export const STATUS_TO_CHAR: Record<SeatStatus, SeatStateChar> = {
  AVAILABLE: "A",
  HELD: "H",
  SOLD: "S",
  BLOCKED: "B",
};

export const CHAR_TO_STATUS: Record<SeatStateChar, SeatStatus> = {
  A: "AVAILABLE",
  H: "HELD",
  S: "SOLD",
  B: "BLOCKED",
};

export function isSeatStateChar(value: unknown): value is SeatStateChar {
  return value === "A" || value === "H" || value === "S" || value === "B";
}

/** Coarse availability for listings. Exact remaining counts would be a free feed for scrapers. */
export type Availability = "AVAILABLE" | "ALMOST_GONE" | "SOLD_OUT";

export function availabilityBucket(soldSeats: number, totalSeats: number): Availability {
  if (totalSeats === 0 || soldSeats >= totalSeats) return "SOLD_OUT";
  return soldSeats / totalSeats > 0.9 ? "ALMOST_GONE" : "AVAILABLE";
}
