import { describe, expect, it } from "vitest";
import { assertTransition } from "../../src/modules/booking/state-machine.js";
import { generateReference } from "../../src/modules/booking/reference.js";
import { statusToBitmap } from "../../src/modules/catalog/seatmap.service.js";
import { slugify } from "../../src/modules/catalog/schedule.service.js";
import { SEAT_PITCH, generateSectionSeats, rowLabel } from "../../src/modules/catalog/venue.service.js";

describe("booking references", () => {
  it("are random, readable and avoid ambiguous characters", () => {
    const refs = new Set(Array.from({ length: 2000 }, generateReference));
    expect(refs.size).toBe(2000);
    for (const ref of refs) expect(ref).toMatch(/^TF-[2-9A-HJ-NP-Z]{5}-[2-9A-HJ-NP-Z]{5}$/);
  });
});

describe("booking state machine", () => {
  it("allows the designed transitions and re-applying the current state", () => {
    expect(() => assertTransition("PENDING_PAYMENT", "CONFIRMED")).not.toThrow();
    expect(() => assertTransition("CONFIRMED", "CONFIRMED")).not.toThrow(); // confirmation runs twice by design
    expect(() => assertTransition("CONFIRMED", "CANCELLED")).not.toThrow();
    expect(() => assertTransition("CANCELLED", "REFUNDED")).not.toThrow();
  });

  it("forbids resurrecting a failed or cancelled booking, and leaving terminal states", () => {
    for (const [from, to] of [
      ["FAILED", "CONFIRMED"],
      ["CANCELLED", "CONFIRMED"],
      ["CONFIRMED", "PENDING_PAYMENT"],
      ["REFUNDED", "CANCELLED"],
    ] as const) {
      expect(() => assertTransition(from, to)).toThrow(/Illegal booking transition/);
    }
  });
});

describe("venue layout generation", () => {
  it("labels rows A..Z then AA, AB", () => {
    expect([0, 1, 25, 26, 27, 51, 52].map(rowLabel)).toEqual(["A", "B", "Z", "AA", "AB", "AZ", "BA"]);
  });

  it("produces unique, non-overlapping coordinates with a centre aisle on wide rows", () => {
    const [stalls, balcony] = generateSectionSeats([
      { name: "Stalls", rows: 3, seatsPerRow: 20, accessibleRows: [3] },
      { name: "Balcony", rows: 2, seatsPerRow: 10, accessibleRows: [] },
    ]);
    expect(stalls).toHaveLength(60);
    expect(balcony).toHaveLength(20);
    const all = [...stalls!, ...balcony!];
    expect(new Set(all.map((s) => `${s.posX},${s.posY}`)).size).toBe(all.length);
    expect(stalls!.filter((s) => s.isAccessible).every((s) => s.rowLabel === "C")).toBe(true);
    // The aisle: seats 10 and 11 of a 20-seat row are further apart than neighbours.
    const row = stalls!.filter((s) => s.rowLabel === "A");
    expect(row[10]!.posX - row[9]!.posX).toBeGreaterThan(SEAT_PITCH);
    expect(row[1]!.posX - row[0]!.posX).toBe(SEAT_PITCH);
    // Narrower sections are centred under wider ones.
    const centre = (seats: typeof row) => (Math.min(...seats.map((s) => s.posX)) + Math.max(...seats.map((s) => s.posX))) / 2;
    expect(Math.abs(centre(row) - centre(balcony!.filter((s) => s.rowLabel === "A")))).toBeLessThanOrEqual(1);
  });
});

describe("seat bitmap", () => {
  it("sets one bit per taken seat, most significant bit first", () => {
    expect([...statusToBitmap("AAAAAAAA")]).toEqual([0]);
    expect([...statusToBitmap("HAAAAAAA")]).toEqual([0b1000_0000]);
    expect([...statusToBitmap("AHSBAAAAS")]).toEqual([0b0111_0000, 0b1000_0000]);
  });
});

describe("slugs", () => {
  it("are URL-safe and diacritic-free", () => {
    expect(slugify("Raag Sandhya: An Evening of Hindustani Classical!")).toBe("raag-sandhya-an-evening-of-hindustani-classical");
    expect(slugify("Café Déjà Vu")).toBe("cafe-deja-vu");
  });
});
