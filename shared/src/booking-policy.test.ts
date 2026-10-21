import { describe, expect, it } from "vitest";
import { canTransition, computeRefund, isTerminal } from "./booking-policy.js";
import { availabilityBucket } from "./seat-status.js";

const now = new Date("2026-10-01T12:00:00Z");
const hoursAhead = (h: number) => new Date(now.getTime() + h * 3_600_000);

describe("refund policy", () => {
  it("refunds in tiers by notice given", () => {
    expect(computeRefund({ totalMinor: 100_000, eventStartsAt: hoursAhead(200), now })).toMatchObject({ allowed: true, refundMinor: 100_000, ratio: 1 });
    expect(computeRefund({ totalMinor: 100_000, eventStartsAt: hoursAhead(100), now })).toMatchObject({ allowed: true, refundMinor: 75_000, ratio: 0.75 });
    expect(computeRefund({ totalMinor: 100_000, eventStartsAt: hoursAhead(30), now })).toMatchObject({ allowed: true, refundMinor: 50_000, ratio: 0.5 });
    expect(computeRefund({ totalMinor: 100_000, eventStartsAt: hoursAhead(10), now })).toMatchObject({ allowed: false, refundMinor: 0 });
    expect(computeRefund({ totalMinor: 100_000, eventStartsAt: hoursAhead(-1), now })).toMatchObject({ allowed: false, refundMinor: 0 });
  });

  it("is inclusive at the tier boundaries", () => {
    expect(computeRefund({ totalMinor: 1000, eventStartsAt: hoursAhead(168), now }).ratio).toBe(1);
    expect(computeRefund({ totalMinor: 1000, eventStartsAt: hoursAhead(72), now }).ratio).toBe(0.75);
    expect(computeRefund({ totalMinor: 1000, eventStartsAt: hoursAhead(24), now }).ratio).toBe(0.5);
  });

  it("floors, never rounds up, so it can never refund money it did not take", () => {
    const decision = computeRefund({ totalMinor: 99_999, eventStartsAt: hoursAhead(30), now });
    expect(decision.refundMinor).toBe(49_999);
    expect(decision.refundMinor + decision.feeMinor).toBe(99_999);
  });
});

describe("booking lifecycle", () => {
  it("knows its legal transitions and terminal states", () => {
    expect(canTransition("PENDING_PAYMENT", "CONFIRMED")).toBe(true);
    expect(canTransition("FAILED", "CONFIRMED")).toBe(false);
    expect(canTransition("CONFIRMED", "CONFIRMED")).toBe(true);
    expect(isTerminal("FAILED")).toBe(true);
    expect(isTerminal("REFUNDED")).toBe(true);
    expect(isTerminal("CONFIRMED")).toBe(false);
  });
});

describe("availability buckets", () => {
  it("never exposes exact counts", () => {
    expect(availabilityBucket(0, 100)).toBe("AVAILABLE");
    expect(availabilityBucket(91, 100)).toBe("ALMOST_GONE");
    expect(availabilityBucket(100, 100)).toBe("SOLD_OUT");
    expect(availabilityBucket(0, 0)).toBe("SOLD_OUT");
  });
});
