import type { SeatMapLayout } from "@ticketforge/shared";

/** Seat spacing in layout units (matches the server's layout generator). */
export const PITCH = 26;
/** Canvas margin in CSS pixels; wide enough for the row letters printed beside each row. */
export const PADDING = 28;

export interface SpatialIndex {
  buckets: Map<string, number[]>;
}

/**
 * Bucket seats into a grid of PITCH-sized cells, so a pointer lookup checks at most nine cells
 * instead of scanning every seat. With 4,000 seats this keeps hover and tap handling well under a
 * frame on a mid-range phone.
 */
export function buildIndex(layout: SeatMapLayout): SpatialIndex {
  const buckets = new Map<string, number[]>();
  layout.seats.forEach((seat, i) => {
    const key = `${Math.floor(seat.x / PITCH)},${Math.floor(seat.y / PITCH)}`;
    const bucket = buckets.get(key);
    if (bucket) bucket.push(i);
    else buckets.set(key, [i]);
  });
  return { buckets };
}

/** Index of the seat under a point in layout coordinates, or null. */
export function hitTest(layout: SeatMapLayout, index: SpatialIndex, x: number, y: number, radius = PITCH * 0.5): number | null {
  const cx = Math.floor(x / PITCH);
  const cy = Math.floor(y / PITCH);
  let best: number | null = null;
  let bestDistance = radius * radius;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (const i of index.buckets.get(`${cx + dx},${cy + dy}`) ?? []) {
        const seat = layout.seats[i]!;
        const d = (seat.x - x) ** 2 + (seat.y - y) ** 2;
        if (d <= bestDistance) {
          bestDistance = d;
          best = i;
        }
      }
    }
  }
  return best;
}

/** Scale that fits the layout's width into the available pixels. */
export function fitScale(layout: SeatMapLayout, width: number, zoom = 1): number {
  return Math.max(((width - PADDING * 2) / Math.max(layout.bounds.width, 1)) * zoom, 0.1);
}

/** Where to print each section's name: centred above its first row. */
export function sectionLabels(layout: SeatMapLayout): Array<{ name: string; x: number; y: number }> {
  const extents = layout.sections.map(() => ({ minX: Infinity, maxX: -Infinity, minY: Infinity }));
  for (const seat of layout.seats) {
    const e = extents[seat.sectionIdx]!;
    e.minX = Math.min(e.minX, seat.x);
    e.maxX = Math.max(e.maxX, seat.x);
    e.minY = Math.min(e.minY, seat.y);
  }
  return layout.sections.map((section, i) => ({ name: section.name, x: (extents[i]!.minX + extents[i]!.maxX) / 2, y: extents[i]!.minY - 20 }));
}

/** A row letter at each end of every row, so a seat can be found from either aisle. */
export function rowLabels(layout: SeatMapLayout): Array<{ text: string; y: number; left: number; right: number }> {
  const rows = new Map<string, { text: string; y: number; left: number; right: number }>();
  for (const seat of layout.seats) {
    const key = `${seat.sectionIdx}:${seat.row}`;
    const row = rows.get(key);
    if (!row) rows.set(key, { text: seat.row, y: seat.y, left: seat.x, right: seat.x });
    else {
      row.left = Math.min(row.left, seat.x);
      row.right = Math.max(row.right, seat.x);
    }
  }
  return [...rows.values()].map((row) => ({ ...row, left: row.left - PITCH * 0.85, right: row.right + PITCH * 0.85 }));
}

/** Free seats per section, from the packed status string. */
export function freeBySection(layout: SeatMapLayout, status: string): number[] {
  const free = layout.sections.map(() => 0);
  layout.seats.forEach((seat, i) => {
    if (status[i] === "A") free[seat.sectionIdx]! += 1;
  });
  return free;
}
