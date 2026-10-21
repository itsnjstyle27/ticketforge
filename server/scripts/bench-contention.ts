/**
 * Pessimistic row locking vs optimistic SERIALIZABLE, measured.
 *
 * The book's central claim (Part I, 7.3) is that under heavy contention SELECT ... FOR UPDATE beats
 * Serializable Snapshot Isolation, because contenders queue instead of aborting and retrying. This
 * script measures it instead of asserting it, in one process against the TEST database:
 *
 *   herd   N buyers want the same single seat (pure contention: exactly one may win)
 *   rush   N buyers each want 2 random seats from a 200-seat hot zone of a 1,000-seat venue
 *
 * Each scenario runs for both strategies on a fresh schedule, at a fixed number of requests in flight
 * (like k6 VUs) with a pinned pool, after a discarded warm-up. Every run ends with a correctness check:
 * a fast run that double-sells is a failed run.
 *
 *   pnpm bench:contention                 # defaults: 1000 requests, 64 in flight, pool 20
 *   pnpm bench:contention -- --requests 2000 --inflight 128
 */
import os from "node:os";
import { performance } from "node:perf_hooks";
import path from "node:path";
import { config as loadEnv } from "dotenv";

loadEnv({ path: path.resolve(import.meta.dirname, "../../.env"), quiet: true });
const arg = (name: string, fallback: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : fallback;
};
const REQUESTS = arg("requests", 1000);
const INFLIGHT = arg("inflight", 64);
const POOL = arg("pool", 20);

// Never benchmark against the development database: point every module at the test database.
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST || "postgresql://ticketforge:ticketforge@127.0.0.1:5432/ticketforge_test";
process.env.DATABASE_DIRECT_URL = process.env.DATABASE_URL;
process.env.DATABASE_POOL_SIZE = String(POOL);
process.env.LOG_LEVEL = "silent";
process.env.MAX_ACTIVE_HOLDS_PER_USER = "5";

const { db } = await import("../src/infra/db.js");
const { registry } = await import("../src/infra/metrics.js");
const { acquireHold, setConcurrencyMode } = await import("../src/modules/inventory/hold.service.js");
const { createVenue } = await import("../src/modules/catalog/venue.service.js");
const { createEvent, createSchedule, getScheduleSetup, publishSchedule } = await import("../src/modules/catalog/schedule.service.js");
const { hashPassword } = await import("../src/modules/auth/password.js");
const { AppError } = await import("../src/errors.js");

type Mode = "pessimistic" | "optimistic";
interface Result {
  scenario: string;
  mode: Mode;
  requests: number;
  wonHolds: number;
  conflicts: number;
  retriesExhausted: number;
  errors: number;
  retries: number;
  wallMs: number;
  attemptsPerSec: number;
  winsPerSec: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  correct: boolean;
}

async function freshSchedule(rows: number, seatsPerRow: number, admin: bigint) {
  const actor = { id: admin };
  const n = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const venue = await createVenue({ name: `Bench ${n}`, city: "Bench", address: "Bench", sections: [{ name: "Main", rows, seatsPerRow, accessibleRows: [] }] }, actor);
  const event = await createEvent({ title: `Bench ${n}`, description: "Benchmark schedule.", category: "music" }, actor);
  const startsAt = new Date(Date.now() + 30 * 86_400_000);
  const { scheduleId } = await createSchedule(
    {
      eventId: event.id,
      venueId: venue.id,
      startsAt: startsAt.toISOString(),
      endsAt: new Date(startsAt.getTime() + 3_600_000).toISOString(),
      salesOpenAt: new Date(Date.now() - 60_000).toISOString(),
      ticketTypes: [{ name: "Standard", priceMinor: 50_000, colorHex: "#3366ff" }],
    },
    actor,
  );
  const setup = await getScheduleSetup(BigInt(scheduleId));
  await publishSchedule(BigInt(scheduleId), { sectionPricing: setup.sections.map((s) => ({ sectionId: s.id, ticketTypeId: setup.ticketTypes[0]!.id })) }, actor);
  const seats = await db.seatInventory.findMany({ where: { scheduleId: BigInt(scheduleId) }, orderBy: { id: "asc" }, select: { seatId: true } });
  return { scheduleId: BigInt(scheduleId), seatIds: seats.map((s) => s.seatId) };
}

async function makeUsers(count: number, hash: string): Promise<bigint[]> {
  const prefix = `bench-${Date.now()}-${Math.random().toString(36).slice(2, 6)}-`;
  await db.user.createMany({ data: Array.from({ length: count }, (_, i) => ({ email: `${prefix}${i}@bench.local`, fullName: "Bench", passwordHash: hash, emailVerifiedAt: new Date() })) });
  return (await db.user.findMany({ where: { email: { startsWith: prefix } }, orderBy: { id: "asc" }, select: { id: true } })).map((u) => u.id);
}

async function retriesSoFar(): Promise<number> {
  const metric = (await registry.getMetricsAsJSON()).find((m) => m.name === "hold_serialization_retries_total");
  return Number(metric?.values[0]?.value ?? 0);
}

const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;

/** Fire `jobs` with at most INFLIGHT outstanding at once, timing each. */
async function runAtConcurrency(jobs: Array<() => Promise<unknown>>) {
  const latencies: number[] = [];
  const outcomes: Array<{ ok: boolean; error?: unknown }> = [];
  let next = 0;
  const started = performance.now();
  await Promise.all(
    Array.from({ length: Math.min(INFLIGHT, jobs.length) }, async () => {
      while (next < jobs.length) {
        const job = jobs[next++]!;
        const t0 = performance.now();
        try {
          await job();
          outcomes.push({ ok: true });
        } catch (error) {
          outcomes.push({ ok: false, error });
        }
        latencies.push(performance.now() - t0);
      }
    }),
  );
  return { latencies: latencies.sort((a, b) => a - b), outcomes, wallMs: performance.now() - started };
}

async function scenario(name: "herd" | "rush", mode: Mode, admin: bigint, hash: string): Promise<Result> {
  setConcurrencyMode(mode);
  const { scheduleId, seatIds } = name === "herd" ? await freshSchedule(1, 10, admin) : await freshSchedule(25, 40, admin);
  const users = await makeUsers(REQUESTS, hash);
  let seed = 2026;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const picks = users.map(() => {
    if (name === "herd") return [seatIds[0]!];
    const a = Math.floor(rand() * 200);
    let b = Math.floor(rand() * 200);
    if (b === a) b = (a + 1) % 200;
    return [seatIds[a]!, seatIds[b]!];
  });

  const retriesBefore = await retriesSoFar();
  const run = await runAtConcurrency(users.map((userId, i) => () => acquireHold({ scheduleId, seatIds: picks[i]!, userId })));
  const retries = (await retriesSoFar()) - retriesBefore;

  const won = run.outcomes.filter((o) => o.ok).length;
  const codes = run.outcomes.filter((o) => !o.ok).map((o) => (o.error instanceof AppError ? o.error.code : "ERROR"));
  const held = await db.seatInventory.count({ where: { scheduleId, status: "HELD" } });
  const perRequest = name === "herd" ? 1 : 2;
  // Correctness: exactly one winner on the herd; every winner owns its seats; nothing else is held.
  const correct = held === won * perRequest && (name !== "herd" || won === 1);
  return {
    scenario: name,
    mode,
    requests: REQUESTS,
    wonHolds: won,
    conflicts: codes.filter((c) => c === "SEATS_UNAVAILABLE" || c === "BUSY").length,
    retriesExhausted: codes.filter((c) => c === "CONFLICT_RETRY").length,
    errors: codes.filter((c) => !["SEATS_UNAVAILABLE", "BUSY", "CONFLICT_RETRY"].includes(c)).length,
    retries,
    wallMs: Math.round(run.wallMs),
    attemptsPerSec: Math.round((REQUESTS / run.wallMs) * 1000),
    winsPerSec: Math.round((won / run.wallMs) * 1000),
    p50: Math.round(pct(run.latencies, 50)),
    p95: Math.round(pct(run.latencies, 95)),
    p99: Math.round(pct(run.latencies, 99)),
    max: Math.round(run.latencies.at(-1) ?? 0),
    correct,
  };
}

async function main() {
  const hash = await hashPassword("bench-password-not-used");
  const admin = (await db.user.create({ data: { email: `bench-admin-${Date.now()}@bench.local`, fullName: "Bench Admin", role: "ADMIN", passwordHash: hash } })).id;

  // Warm-up (discarded): JIT, connection establishment, plan caches.
  for (const mode of ["pessimistic", "optimistic"] as const) await scenario("rush", mode, admin, hash);

  const results: Result[] = [];
  for (const name of ["herd", "rush"] as const) {
    for (const mode of ["pessimistic", "optimistic"] as const) {
      const r = await scenario(name, mode, admin, hash);
      results.push(r);
      console.error(`done: ${name}/${mode}`);
    }
  }

  const cpu = os.cpus()[0]?.model.trim() ?? "unknown CPU";
  console.log(`\nHardware: ${cpu}, ${os.cpus().length} logical cores, ${Math.round(os.totalmem() / 2 ** 30)} GB RAM, ${os.platform()} ${os.release()}`);
  console.log(`PostgreSQL on the same machine. Pool ${POOL}, ${INFLIGHT} requests in flight, ${REQUESTS} requests per run, warm-up discarded.\n`);
  console.log("| Scenario | Strategy | Won holds | Conflicts (409) | Retries exhausted | Errors | 40001 retries | Attempts/s | Wins/s | p50 ms | p95 ms | p99 ms | max ms | Correct |");
  console.log("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const r of results) {
    console.log(
      `| ${r.scenario} | ${r.mode} | ${r.wonHolds} | ${r.conflicts} | ${r.retriesExhausted} | ${r.errors} | ${r.retries} | ${r.attemptsPerSec} | ${r.winsPerSec} | ${r.p50} | ${r.p95} | ${r.p99} | ${r.max} | ${r.correct ? "yes" : "NO"} |`,
    );
  }
  if (results.some((r) => !r.correct || r.errors > 0)) process.exitCode = 1;
}

main()
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$disconnect();
  });
