// REALISTIC SALES-OPEN RUSH: arrivals ramp from browsing to a spike, people load the seat map, think,
// then try to hold seats they may or may not get. Some abandon (release), the rest let holds expire.
//
//   pnpm load:tokens -- --users 2000
//   k6 run -e SCHEDULE_ID=1 load/realistic-rush.js
//
// Methodology (record it next to any number you quote): hardware, pool size (DATABASE_POOL_SIZE),
// whether Redis is in use, and discard the first 30 s as warm-up. Report p50/p95/p99, never averages.
// Think time is not optional: without it you are testing a bot storm, not a rush.
import http from "k6/http";
import { check, group, sleep } from "k6";
import { Rate, Trend } from "k6/metrics";

const seatmapLatency = new Trend("seatmap_latency", true);
const holdLatency = new Trend("hold_latency", true);
const holdWon = new Rate("hold_won");

export const options = {
  scenarios: {
    rush: {
      executor: "ramping-arrival-rate",
      startRate: 10,
      timeUnit: "1s",
      preAllocatedVUs: 200,
      maxVUs: Number(__ENV.MAX_VUS || 2000),
      stages: [
        { target: 50, duration: "30s" }, // pre-sale browsing (warm-up, discard)
        { target: Number(__ENV.PEAK || 500), duration: "10s" }, // SALES OPEN: the spike
        { target: Number(__ENV.PEAK || 500), duration: "60s" }, // sustained rush
        { target: 20, duration: "30s" }, // decay
      ],
    },
  },
  thresholds: {
    seatmap_latency: ["p(99)<300"],
    hold_latency: ["p(99)<1000"],
    http_req_failed: ["rate<0.01"], // 409s are expected outcomes, not failures (see responseCallback)
  },
};

http.setResponseCallback(http.expectedStatuses(200, 201, 204, 409, 429));

const BASE = __ENV.BASE_URL || "http://localhost:4000";
const SCHEDULE = __ENV.SCHEDULE_ID;
const TOKENS = JSON.parse(open(__ENV.TOKENS_FILE || "./tokens.json"));

export function setup() {
  if (!SCHEDULE) throw new Error("Pass -e SCHEDULE_ID=<id>");
  const map = http.get(`${BASE}/api/v1/schedules/${SCHEDULE}/seatmap`).json();
  return { seatIds: map.layout.seats.map((s) => s.seatId) };
}

export default function (data) {
  const token = TOKENS[Math.floor(Math.random() * TOKENS.length)];
  const auth = { Authorization: `Bearer ${token}` };

  group("load seat map", () => {
    const res = http.get(`${BASE}/api/v1/schedules/${SCHEDULE}/seatmap/status`, { headers: auth, tags: { name: "GET seatmap status" } });
    seatmapLatency.add(res.timings.duration);
    check(res, { "seat map ok": (r) => r.status === 200 });
  });

  sleep(2 + Math.random() * 6); // choosing seats takes people seconds

  group("attempt hold", () => {
    // Demand concentrates at the front: most people want the first third of the map.
    const zone = Math.max(2, Math.floor(data.seatIds.length / 3));
    const a = Math.floor(Math.random() * zone);
    const seatIds = [...new Set([data.seatIds[a], data.seatIds[Math.min(a + 1, data.seatIds.length - 1)]])];
    const res = http.post(`${BASE}/api/v1/holds`, JSON.stringify({ scheduleId: SCHEDULE, seatIds }), {
      headers: { ...auth, "Content-Type": "application/json", "Idempotency-Key": `rush-${__VU}-${__ITER}-${Date.now()}` },
      tags: { name: "POST /holds" },
    });
    holdLatency.add(res.timings.duration);
    holdWon.add(res.status === 201);
    check(res, { "hold resolved cleanly": (r) => r.status === 201 || r.status === 409 || r.status === 429 });

    // A third of winners change their mind and release; the rest let the hold run out.
    if (res.status === 201 && Math.random() < 0.33) {
      http.del(`${BASE}/api/v1/holds/${res.json().holdId}`, null, { headers: auth, tags: { name: "DELETE /holds" } });
    }
  });
}
