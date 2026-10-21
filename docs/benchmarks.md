# Benchmarks

Numbers without methodology are worthless. Everything below says how it was measured, and every run ends with a correctness check: a run that is fast while double-selling is a failed run.

## Pessimistic row locks vs optimistic SERIALIZABLE

`pnpm bench:contention` (source: `server/scripts/bench-contention.ts`) calls the hold service directly, in one process, against the **test** database. It isolates the database layer: no HTTP, no rate limits, no fast-reject bitmap.

- **Pessimistic** (the default): READ COMMITTED, per-user advisory lock for the quota, `SELECT ... FOR UPDATE ORDER BY id`, conditional update.
- **Optimistic** (`CONCURRENCY_MODE=optimistic`): SERIALIZABLE, plain read, version-guarded update, up to six attempts with jittered backoff on 40001, then a 409.

Scenarios, each on a freshly published schedule with fresh users:

- **herd:** every request wants the same single seat. Exactly one may win.
- **rush:** a 1,000-seat venue; every request wants 2 random seats from a 200-seat hot zone, so baskets overlap partially and constantly.

Methodology: requests run with a fixed number in flight (like k6 virtual users), the database pool is pinned at 20, one full warm-up pass per strategy is discarded, latency is per request including pool queueing, percentiles not averages.

Hardware: 12th Gen Intel Core i5-12450H (12 logical cores), 16 GB RAM, Windows 11, PostgreSQL 17 (embedded) on the same machine, no Redis.

### 64 in flight, 1,000 requests per run

| Run | Scenario | Strategy | Won | 409 conflicts | Retries exhausted | 40001 retries | Attempts/s | Wins/s | p50 ms | p95 ms | p99 ms | max ms | Correct |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | herd | pessimistic | 1 | 999 | 0 | 0 | 851 | 1 | 76 | 81 | 83 | 84 | yes |
| 1 | herd | optimistic | 1 | 999 | 0 | 19 | 1145 | 1 | 55 | 63 | 74 | 79 | yes |
| 1 | rush | pessimistic | 91 | 909 | 0 | 0 | 808 | 74 | 77 | 101 | 111 | 122 | yes |
| 1 | rush | optimistic | 85 | 819 | 96 | 816 | 428 | 36 | 80 | 537 | 605 | 668 | yes |
| 2 | herd | pessimistic | 1 | 999 | 0 | 0 | 843 | 1 | 76 | 82 | 84 | 86 | yes |
| 2 | herd | optimistic | 1 | 999 | 0 | 19 | 1157 | 1 | 55 | 60 | 74 | 80 | yes |
| 2 | rush | pessimistic | 91 | 909 | 0 | 0 | 821 | 75 | 74 | 104 | 117 | 122 | yes |
| 2 | rush | optimistic | 86 | 823 | 91 | 813 | 445 | 38 | 82 | 504 | 566 | 604 | yes |

### 128 in flight, 2,000 requests per run

| Scenario | Strategy | Won | 409 conflicts | Retries exhausted | 40001 retries | Attempts/s | Wins/s | p50 ms | p95 ms | p99 ms | max ms | Correct |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| herd | pessimistic | 1 | 1999 | 0 | 0 | 876 | 0 | 146 | 159 | 162 | 164 | yes |
| herd | optimistic | 1 | 1999 | 0 | 19 | 1177 | 1 | 104 | 135 | 143 | 149 | yes |
| rush | pessimistic | 95 | 1905 | 0 | 0 | 846 | 40 | 148 | 173 | 194 | 207 | yes |
| rush | optimistic | 97 | 1839 | 64 | 858 | 629 | 31 | 121 | 787 | 991 | 1072 | yes |

### Reading the results

- **Both strategies were correct in every run:** exactly one herd winner, and every held seat belongs to exactly one winning hold.
- **Single hot seat: optimistic is faster** (about 1,150 vs 850 attempts/s, lower p99). Once the winner commits, everyone else reads HELD and fails without writing, so almost nothing conflicts (19 retries). Pessimistic waiters queue on the row lock and hand it along one at a time. On the real HTTP path this traffic is what the Redis fast-reject bitmap removes before it reaches PostgreSQL.
- **Overlapping baskets on a hot zone: pessimistic wins clearly.** Optimistic aborted over 800 times per run, delivered about half the attempts per second at 64 in flight (428 vs 808) and three quarters at 128 (629 vs 846), had a p99 about five times worse at both 64 and 128 in flight (605 vs 111 ms, 991 vs 194 ms), and turned away 64 to 96 buyers who exhausted their retries even though some of their seats may still have been free. Pessimistic transactions queue instead of thrash: no aborts, no retries, a tight tail.
- So the honest conclusion is narrower than "pessimistic beats optimistic under contention": **pessimistic wins when transactions write overlapping sets; when they mostly read a decided outcome, optimistic is cheaper.** A seat-selection rush is mostly the former, and the bitmap absorbs the latter.
- The pool, not CPU, bounds throughput here: 20 connections cap true concurrency, and both scenarios plateau near 850 attempts/s for pessimistic regardless of 64 or 128 in flight; extra in-flight requests only add queueing latency.

Reproduce:

```bash
pnpm services:local                 # or docker compose up -d
pnpm bench:contention               # defaults: 1000 requests, 64 in flight, pool 20
pnpm bench:contention -- --requests 2000 --inflight 128 --pool 40
```

## Load tests over HTTP (k6)

`load/` holds the end-to-end scripts. They exercise the whole HTTP path (auth, rate limits, idempotency, fast-reject, the hold transaction). They were written for this project but **not run in the environment above** (k6 was not installed), so there are no k6 numbers here yet.

```bash
pnpm load:tokens -- --users 500                          # accounts + tokens -> load/tokens.json
k6 run -e SCHEDULE_ID=1 load/thundering-herd.js          # 500 VUs, one seat, all at once
k6 run -e SCHEDULE_ID=1 -e PEAK=500 load/realistic-rush.js  # ramped arrivals with think time
psql "$DATABASE_URL" -v schedule=1 -f load/check.sql     # invariants and lock-wait breakdown
```

- `thundering-herd.js` fails the run if more than one hold succeeds, if anything returns a 5xx, or if any response is not a 201 or 409.
- `realistic-rush.js` models browsing, a 10-second spike, a sustained rush and decay, with 2 to 8 seconds of think time, demand concentrated on the front third of the map, and a third of winners releasing their seats.
- Record the hardware, `DATABASE_POOL_SIZE`, whether `REDIS_URL` was set, and discard the first 30 seconds. Always finish with `load/check.sql`.
