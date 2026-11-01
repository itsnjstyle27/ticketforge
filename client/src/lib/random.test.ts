import { describe, expect, it } from "vitest";
import { hashString, randomFrom } from "./random";

describe("seeded randomness", () => {
  it("hashes the same string to the same value", () => {
    expect(hashString("Neon Skyline")).toBe(hashString("Neon Skyline"));
    expect(hashString("Neon Skyline")).not.toBe(hashString("Neon Skyline 2"));
  });

  it("replays the same sequence for the same seed", () => {
    const a = randomFrom("seed");
    const b = randomFrom("seed");
    const first = Array.from({ length: 5 }, a);
    expect(Array.from({ length: 5 }, b)).toEqual(first);
    expect(Array.from({ length: 5 }, randomFrom("other"))).not.toEqual(first);
  });

  it("stays within [0, 1)", () => {
    const next = randomFrom("range");
    for (let i = 0; i < 1000; i++) {
      const v = next();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });
});
