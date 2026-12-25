import { describe, expect, it } from "vitest";
import { type State, reducer } from "./live-status";

const index = new Map([
  ["10", 0],
  ["11", 1],
  ["12", 2],
]);
const start: State = { source: 1, status: "AAA", versions: new Map() };

describe("live seat status", () => {
  it("applies deltas and ignores one older than what it already has", () => {
    const sold = reducer(start, { type: "deltas", updates: [["11", "S", 4]], index });
    expect(sold.status).toBe("ASA");
    expect(reducer(sold, { type: "deltas", updates: [["11", "H", 3]], index }).status).toBe("ASA");
  });

  it("keeps a delta that arrived while a resync was in flight", () => {
    const before = reducer(start, { type: "deltas", updates: [["10", "H", 1]], index });
    const during = reducer(before, { type: "deltas", updates: [["12", "S", 2]], index });
    // The response was built before seat 12 sold, and shows seat 10 free again.
    expect(reducer(during, { type: "resync", status: "AAA", before: before.versions }).status).toBe("AAS");
  });
});
