import { describe, expect, it } from "vitest";
import { formatDuration, formatMinor, relativeTime } from "./format";

describe("formatting", () => {
  it("formats paise as rupees, dropping .00", () => {
    expect(formatMinor(450_000)).toBe("₹4,500");
    expect(formatMinor(69_900)).toBe("₹699");
    expect(formatMinor(12_345)).toBe("₹123.45");
    expect(formatMinor(1_00_00_000)).toBe("₹1,00,000"); // Indian digit grouping
  });

  it("formats countdowns", () => {
    expect(formatDuration(478_000)).toBe("7:58");
    expect(formatDuration(5_000)).toBe("0:05");
    expect(formatDuration(-1)).toBe("0:00");
    expect(formatDuration(3 * 3_600_000 + 125_000)).toBe("3h 02m");
  });

  it("describes relative times", () => {
    const now = Date.parse("2026-10-18T12:00:00Z");
    expect(relativeTime("2026-10-18T12:10:00Z", now)).toBe("in 10 minutes");
    expect(relativeTime("2026-10-16T12:00:00Z", now)).toBe("2 days ago");
  });
});
