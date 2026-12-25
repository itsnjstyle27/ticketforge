/**
 * Available, held, sold or blocked. One character per seat on the wire: a 4,000-seat map is a 4 KB
 * string, not 250 KB of JSON.
 */
export type SeatStateChar = "A" | "H" | "S" | "B";

/** Coarse availability for listings. Exact remaining counts would be a free feed for scrapers. */
export type Availability = "AVAILABLE" | "ALMOST_GONE" | "SOLD_OUT";

export function availabilityBucket(soldSeats: number, totalSeats: number): Availability {
  if (totalSeats === 0 || soldSeats >= totalSeats) return "SOLD_OUT";
  return soldSeats / totalSeats > 0.9 ? "ALMOST_GONE" : "AVAILABLE";
}
