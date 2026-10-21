import type { SeatMapLayout } from "@ticketforge/shared";
import { describe, expect, it } from "vitest";
import { PADDING, PITCH, buildIndex, fitScale, hitTest, sectionLabels } from "./geometry";

function grid(rows: number, cols: number): SeatMapLayout {
  const seats = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      seats.push({ seatId: `${r * cols + c + 1}`, label: `S ${r}-${c}`, row: String.fromCharCode(65 + r), number: c + 1, x: 13 + c * PITCH, y: 100 + r * 28, sectionIdx: r < rows / 2 ? 0 : 1, accessible: false });
    }
  }
  return {
    scheduleId: "1",
    sections: [
      { id: "1", name: "Front", ticketTypeId: "1", colorHex: "#ff0000", priceMinor: 1000 },
      { id: "2", name: "Back", ticketTypeId: "2", colorHex: "#0000ff", priceMinor: 500 },
    ],
    seats,
    bounds: { width: cols * PITCH, height: 100 + rows * 28 },
  };
}

describe("seat map hit testing", () => {
  const layout = grid(40, 100); // 4,000 seats
  const index = buildIndex(layout);

  it("finds the seat under a point within half a pitch of its centre", () => {
    const seat = layout.seats[1234]!;
    expect(hitTest(layout, index, seat.x, seat.y)).toBe(1234);
    expect(hitTest(layout, index, seat.x + PITCH * 0.3, seat.y - PITCH * 0.3)).toBe(1234);
    // The corner between four seats is a gap, not a seat.
    expect(hitTest(layout, index, seat.x + PITCH * 0.5, seat.y - 14)).toBeNull();
  });

  it("returns null in the gaps and outside the map", () => {
    expect(hitTest(layout, index, -50, -50)).toBeNull();
    expect(hitTest(layout, index, layout.seats[0]!.x, 40)).toBeNull(); // the stage area
  });

  it("agrees with a brute-force nearest-seat search", () => {
    let seed = 9;
    const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let n = 0; n < 500; n++) {
      const x = rand() * layout.bounds.width;
      const y = 80 + rand() * (layout.bounds.height - 80);
      let best: number | null = null;
      let bestD = (PITCH * 0.5) ** 2;
      layout.seats.forEach((s, i) => {
        const d = (s.x - x) ** 2 + (s.y - y) ** 2;
        if (d <= bestD) {
          bestD = d;
          best = i;
        }
      });
      expect(hitTest(layout, index, x, y)).toBe(best);
    }
  });
});

describe("layout fitting", () => {
  it("fits the map width into the available pixels and scales with zoom", () => {
    const layout = grid(2, 10);
    const scale = fitScale(layout, 400);
    expect(layout.bounds.width * scale + PADDING * 2).toBeCloseTo(400);
    expect(fitScale(layout, 400, 2)).toBeCloseTo(scale * 2);
  });

  it("centres each section label above its first row", () => {
    const labels = sectionLabels(grid(4, 10));
    expect(labels.map((l) => l.name)).toEqual(["Front", "Back"]);
    expect(labels[0]!.y).toBeLessThan(labels[1]!.y);
    expect(labels[0]!.x).toBeCloseTo(13 + 4.5 * PITCH);
  });
});
