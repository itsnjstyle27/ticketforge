// THE HEADLINE STRESS TEST: 500 virtual users try to hold the same seat at the same instant.
// Not realistic traffic: a test of the contention path specifically, which is the thing claimed solved.
//
//   pnpm load:tokens -- --users 500
//   k6 run -e SCHEDULE_ID=1 load/thundering-herd.js
//
// Passes only if exactly one hold succeeds, nothing returns a 5xx, and losers are refused quickly.
// Then run load/check.sql: throughput while double-selling is not throughput.
import http from "k6/http";
import { check } from "k6";
import { Counter, Rate, Trend } from "k6/metrics";

const holdSuccess = new Counter("hold_success");
const holdConflict = new Counter("hold_conflict");
const holdError = new Counter("hold_error");
const holdLatency = new Trend("hold_latency", true);
const correct = new Rate("correct_responses");

export const options = {
  scenarios: {
    herd: {
      // No ramp: every VU fires its single request together. A ramp would hide the contention.
      executor: "per-vu-iterations",
      vus: Number(__ENV.VUS || 500),
      iterations: 1,
      maxDuration: "60s",
    },
  },
  thresholds: {
    hold_success: ["count<=1"], // more than one winner is a correctness failure
    hold_error: ["count==0"], // no 5xx, no timeouts, no leaked deadlocks
    hold_latency: ["p(99)<2000"],
    correct_responses: ["rate==1"],
  },
};

const BASE = __ENV.BASE_URL || "http://localhost:4000";
const SCHEDULE = __ENV.SCHEDULE_ID;
const TOKENS = JSON.parse(open(__ENV.TOKENS_FILE || "./tokens.json"));

export function setup() {
  if (!SCHEDULE) throw new Error("Pass -e SCHEDULE_ID=<id>");
  const map = http.get(`${BASE}/api/v1/schedules/${SCHEDULE}/seatmap`).json();
  const free = map.status.indexOf("A");
  if (free < 0) throw new Error("No free seat to fight over");
  return { seatId: map.layout.seats[free].seatId };
}

export default function (data) {
  const token = TOKENS[(__VU - 1) % TOKENS.length];
  const res = http.post(`${BASE}/api/v1/holds`, JSON.stringify({ scheduleId: SCHEDULE, seatIds: [data.seatId] }), {
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "Idempotency-Key": `herd-${__VU}-${Date.now()}` },
    tags: { name: "POST /holds" },
  });
  holdLatency.add(res.timings.duration);
  if (res.status === 201) holdSuccess.add(1);
  else if (res.status === 409) holdConflict.add(1);
  else holdError.add(1);
  // A correct response is a 201 or a 409. A 500, a timeout or a deadlock leaking through is not.
  correct.add(res.status === 201 || res.status === 409);
  check(res, {
    "no server errors": (r) => r.status < 500,
    "conflicts are fast": (r) => r.status !== 409 || r.timings.duration < 1000,
  });
}
