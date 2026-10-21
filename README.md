# TicketForge

A primary-market ticketing platform built around one hard problem: **a seat is inventory with a quantity of exactly one, and when a popular show goes on sale, thousands of people try to claim the same row in the same few milliseconds.** Exactly one must win, everyone else must be refused quickly and cleanly, and the seat must not leak if the winner walks away from checkout.

Live canvas seat maps, PostgreSQL row-locked holds, a transactional outbox, idempotent payment confirmation over three independent paths, signed single-use tickets, and a concurrency test suite that attacks all of it.

![Live seat map](docs/screenshots/seat-map.jpg)

| Someone else takes your seat, live | Webhook-confirmed booking with QR ticket |
|---|---|
| ![A selected seat taken by another buyer disappears from the selection in real time](docs/screenshots/seat-taken-live.jpg) | ![Confirmed booking with a signed QR ticket and refund quote](docs/screenshots/ticket.jpg) |
| **Admin: live schedule dashboard** | **Ops: worker heartbeat, outbox, dead letters** |
| ![Dashboard with seat counts, revenue, hold conversion, active holds](docs/screenshots/admin-dashboard.jpg) | ![Ops page showing healthy background jobs](docs/screenshots/admin-ops.jpg) |

---

## Why this is not a CRUD app

| Naive approach | Why it fails | What TicketForge does |
|---|---|---|
| `SELECT` the seat, then `UPDATE` it | Time-of-check to time-of-use: both buyers see it free, both write | `SELECT ... FOR UPDATE` and decide **inside** the lock |
| Wrap it in a transaction | READ COMMITTED still allows the lost update; a plain read takes no lock | Explicit row lock, re-read on wake-up (EvalPlanQual) |
| Lock a basket of seats one by one | Two overlapping baskets in different orders deadlock | One global lock order, seats always `ORDER BY id`: a wait-for cycle cannot exist |
| Holds as Redis keys with a TTL | Not durable, expiry is lazy and not transactional with the payment | The database row **is** the hold (`HELD` + `held_until`); Redis only mirrors |
| Trust the browser's payment callback | The browser closes, the train enters a tunnel | Client callback + signed webhook + a reconciler that asks the gateway |
| Send the email after commit | Crash between commit and send loses it; send before commit emails a ticket that does not exist | Transactional outbox, delivered at least once by a worker |

> **The governing rule:** PostgreSQL is the only source of truth for seat state. Redis is an accelerator. Delete Redis entirely and the system stays correct, only slower. (There is a test that does exactly that.)

## What's in it

- **Buyers:** event discovery with keyset pagination and filters, a canvas seat map for 1,000+ seats with live WebSocket updates, an accessible list view with real buttons for keyboard and screen-reader users, best-available seating (gaps-and-islands plus `SKIP LOCKED`), hold countdowns on the server's clock, checkout, QR tickets, tiered self-service cancellation.
- **Payments:** Razorpay (Orders, Checkout, webhooks, refunds over REST) behind a gateway port, plus a local mock gateway with the same signature schemes so every path runs offline. Amounts are computed server-side only; captures with the wrong amount, late captures and duplicate payments are refunded automatically.
- **Tickets:** HMAC-signed QR payloads that verify offline, single-use scanning via a conditional update, voiding on cancellation, secret rotation.
- **Admin and ops:** schedule creation and set-based publishing, live per-show dashboard (one-pass `FILTER` aggregates, hold conversion, most active accounts), blocking and unblocking seats, force-release that refuses while a payment is in flight, support cancellations, an append-only audit log enforced by a database trigger, a gate scanner (paste or camera), worker heartbeat, outbox depth and dead-letter retry.
- **Identity:** Argon2id, 15-minute access tokens kept only in memory, rotating httpOnly refresh tokens with family revocation on reuse, email verification before booking, pinned JWT algorithm, rate limits that fail open.

| | |
|---|---|
| API | Node.js 22, TypeScript 5.9 (strict), Fastify 5, Zod 4, Socket.IO 4, pino |
| Data | PostgreSQL 17, Prisma 7 (`prisma-client` generator, `@prisma/adapter-pg`), raw SQL for every lock site, BIGINT ids, integer paise, `timestamptz` everywhere |
| Cache / bus | Redis (ioredis) with an in-process fallback; event bus is Redis pub/sub or PostgreSQL `LISTEN/NOTIFY` |
| Worker | Same codebase, separate process: outbox dispatcher, hold sweeper, payment reconciler, maintenance |
| Web | React 19, Vite 8, Tailwind CSS 4, TanStack Query, Zustand, react-router 7, canvas rendering |
| Tests | Vitest 5 against a real PostgreSQL: 103 tests (unit, integration, concurrency proof) |
| Delivery | Multi-stage Dockerfile (api, worker, migrate, web), Caddy, PgBouncer, GitHub Actions |

## Architecture

```mermaid
flowchart LR
  B["Browser SPA<br/>React + canvas seat map"] -- "HTTPS + WebSocket" --> C["Caddy<br/>TLS, SPA, proxy"]
  C --> A1["API node"]
  C --> A2["API node"]
  A1 -- transactions --> PB["PgBouncer<br/>transaction mode"]
  A2 -- transactions --> PB
  PB --> PG[("PostgreSQL<br/>source of truth")]
  A1 -. "cache, rate limits, fast-reject bitmap" .-> R[("Redis<br/>accelerator")]
  A2 -.-> R
  PG -- "NOTIFY on commit" --> W["Worker"]
  W -- "outbox, sweeper, reconciler" --> PG
  W -- "seat events" --> BUS{{"Redis pub/sub or<br/>Postgres NOTIFY"}}
  BUS --> A1
  BUS --> A2
  W -- "refunds, ground truth" --> G["Razorpay /<br/>mock gateway"]
  G -- "signed webhooks" --> C
```

A hold request goes: authenticate, rate limit by user, claim the `Idempotency-Key`, check the Redis bitmap (an obviously-taken seat is refused in about a millisecond without touching PostgreSQL), then one READ COMMITTED transaction that takes a per-user advisory lock for the quota, locks the seat rows `ORDER BY id FOR UPDATE`, decides, writes the hold and an outbox row. The outbox insert fires a transactional `NOTIFY`; the worker publishes the change; every API node coalesces changes for 100 ms and pushes deltas to its own sockets. Details, the lock order and the payment failure matrix are in [docs/architecture.md](docs/architecture.md).

## How it is shown to be correct

Seven layers, cheapest first; the last one is the guarantee and the rest are performance:

1. Redis bitmap fast-reject (can only refuse, never grant, so staleness is safe)
2. Sliding-window rate limit (atomic Lua script)
3. Three-state idempotency keys, arbitrated by a unique constraint, with lease takeover
4. `SELECT ... FOR UPDATE` under READ COMMITTED
5. `ORDER BY id` everywhere seats are locked
6. Conditional `UPDATE ... WHERE` that repeats the predicate
7. CHECK constraints and unique indexes that make an inconsistent state unrepresentable

The concurrency suite states five invariants and attacks them: **I1** no seat sold twice, **I2** no seat left held past expiry, **I3** available + held + sold + blocked = total, **I4** every live hold owns exactly its seats, **I5** every captured payment ends as a confirmed booking or a refund. It runs 200 simultaneous claims on one seat (exactly one winner, 199 clean 409s), 500 overlapping multi-seat requests in random order (zero deadlocks), mixed storms of holds, forced expiries, inline reclaims, releases and sweeps, payments racing hold expiry and rival buyers, and a differential test that must match a serial reference model operation by operation.

The deadlock test is mutation-checked: with the locking query changed to lock seats in request order instead of `ORDER BY id`, it saw 16 deadlocks and failed; restored, zero.

## Measured: pessimistic locking vs optimistic SERIALIZABLE

`pnpm bench:contention` runs both strategies against the test database at a fixed number of requests in flight, after a discarded warm-up, and checks correctness after every run. Laptop numbers (i5-12450H, 16 GB, PostgreSQL on the same machine, pool 20, 64 in flight, 1,000 requests per run):

| Scenario | Strategy | Holds won | 40001 retries | Gave up after retries | Attempts/s | Wins/s | p99 | Correct |
|---|---|---|---|---|---|---|---|---|
| One seat, 1,000 buyers | pessimistic | 1 | 0 | 0 | 851 | 1 | 83 ms | yes |
| One seat, 1,000 buyers | optimistic | 1 | 19 | 0 | 1,145 | 1 | 74 ms | yes |
| 2 seats each, 200-seat hot zone | pessimistic | 91 | 0 | 0 | 808 | 74 | 111 ms | yes |
| 2 seats each, 200-seat hot zone | optimistic | 85 | 816 | 96 | 428 | 36 | 605 ms | yes |

The result is more interesting than "pessimistic wins": on a single hot seat optimistic is faster, because once the winner commits everyone else reads HELD and fails without writing, while pessimistic waiters hand the row lock along one at a time (exactly the traffic the fast-reject bitmap removes on the real HTTP path). On multi-seat baskets over a contended zone, SSI aborts and retries pile up: half the throughput, a p99 five times worse, and 96 buyers turned away by retry exhaustion. Methodology, all runs and the k6 scripts are in [docs/benchmarks.md](docs/benchmarks.md).

## Quick start

Requirements: **Node.js 22.12+** and **pnpm 11** (`corepack enable` provides it). PostgreSQL comes from either an embedded server (no Docker) or docker-compose; Redis is optional.

```bash
corepack enable
pnpm install
pnpm setup:env          # creates .env with fresh random secrets and demo passwords
```

Start PostgreSQL, pick one, and keep it running:

```bash
pnpm services:local     # embedded PostgreSQL 17 on 127.0.0.1:5432, data in .local/
docker compose up -d    # or Docker: PostgreSQL 17 + Redis 8 (then set REDIS_URL in .env)
```

Create the schema, load the demo data and run everything:

```bash
pnpm db:deploy          # apply migrations
pnpm db:seed            # 5 venues, 12 shows, 48 bookings made through the real flow
pnpm dev                # API :4000, worker, web http://localhost:5173 (watch mode)
```

`pnpm start:local` runs the same stack from compiled output instead of watch mode.

**Demo accounts** (passwords are the `SEED_*_PASSWORD` values `pnpm setup:env` wrote to `.env`):

| Account | Email |
|---|---|
| Admin | `admin@ticketforge.local` |
| Buyer | `asha@ticketforge.local` |

In development, emails (verification links, confirmations) are printed to the worker's log. The mock payment sheet has a switch that drops the browser callback, so you can watch the webhook confirm the booking instead; set `MOCK_WEBHOOK_DELAY_MS=-1` to drop the webhook too and let the reconciler recover it.

## Scripts

| Command | What it does |
|---|---|
| `pnpm dev` | Shared package watcher, API, worker and Vite together |
| `pnpm start:local` | Build once, run the compiled API and worker plus Vite |
| `pnpm check` | Lint, type-check and unit tests |
| `pnpm test:integration` | Integration tests against the test database |
| `pnpm test:concurrency` | The concurrency proof suite |
| `pnpm bench:contention` | Pessimistic vs optimistic benchmark (test database) |
| `pnpm load:tokens` | Mint accounts and tokens for the k6 scripts in `load/` |
| `pnpm db:migrate` / `db:deploy` / `db:seed` / `db:reset` | Prisma migrations and seed |
| `pnpm build` | Production build of every package |

## Testing

| Suite | Tests | Runs against |
|---|---|---|
| Shared (refund policy, lifecycle, buckets) | 5 | nothing |
| Server unit (QR, signatures, tokens, Argon2, layout, bitmap) | 14 | nothing |
| Client unit (hit-testing, layout fit, formatting) | 8 | nothing |
| Integration (auth, catalog, holds API, bookings and payments, admin and tickets, worker, resilience, cache contract) | 60 | PostgreSQL |
| Concurrency proof | 16 | PostgreSQL |

Database tests never mock the database (`FOR UPDATE` against a mock is a no-op) and never wrap tests in a rollback transaction (that would serialise the concurrency being tested); they truncate between tests instead. Only the payment gateway is stubbed, and only where a test needs a gateway that lies. In CI the cache contract also runs against a real Redis.

## Design notes: problems found and fixed along the way

The design started from a written reference architecture for this kind of system. Building it surfaced problems in that reference that are fixed here:

- **A deadlock between the sweeper and payment confirmation.** The reference sweeper locks seats and then holds; confirmation locks the hold and then seats. They can deadlock exactly when a hold expires during payment. Here every path follows one global lock order, and the sweeper goes hold-first with `SKIP LOCKED`, so a paying customer always wins the tie and the sweeper never waits.
- **Refund intents rolled back by their own error.** Throwing inside the confirmation transaction for an orphaned payment would roll back the refund it just queued. Outcomes commit first; the error is raised after.
- **Late captures kept the money.** A capture arriving for a booking already failed or cancelled was refused, not refunded. Now it is refunded.
- **Webhooks marked "seen" before processing**, so a failed attempt became a "duplicate" on retry. The event id is recorded only after success.
- **Per-user hold limits checked outside the transaction** (a check-then-act race). They run inside it, behind a transaction-scoped advisory lock.
- **Duplicate realtime deliveries** with a Socket.IO adapter on every node. Here each node emits only to its own sockets.
- Smaller gaps: a `voided_at` column instead of an epoch-0 sentinel, idempotency leases that expire, outbox backoff and dead-lettering, a `sold_seats` drift check, WebSocket backpressure with gap detection and re-sync, email verification before purchase, and an accessible seat list.

## Known limitations

- Single region and a single PostgreSQL primary; the mitigation is a replica with documented failover, not multi-primary inventory.
- Benchmarks are from a laptop with the database on the same machine. The comparison is the finding, not the absolute numbers. The k6 scripts are written but were not run in this environment.
- Verification checks invariants, not linearizability. A Jepsen-style history checker would be strictly stronger.
- No virtual waiting room and no payment-instrument de-duplication; both are designed, neither is built.
- Without Redis, rate limits and the fast-reject bitmap are per API process, which is fine for one node and wrong for several.

## Project structure

```
shared/     types, Zod schemas, refund policy and booking lifecycle (used by API and web)
server/
  prisma/   schema, migrations (init + hand-written hardening), seed
  src/      config, http (errors, auth, idempotency, rate limits), infra (db, kv, bus, outbox)
            modules: auth, catalog, inventory, booking, payment, ticket, admin, notification
            realtime (Socket.IO, batching), worker (outbox, sweeper, reconciler, maintenance)
  tests/    unit, integration, concurrency (the proof suite), factories
  scripts/  embedded PostgreSQL, contention benchmark, load-test tokens
client/     React SPA: seat map (canvas + list), checkout, tickets, admin console
load/       k6 scripts and the post-run SQL checks
docker/     Dockerfile (api, worker, migrate, web), Caddyfile
docs/       architecture, benchmarks, API reference, screenshots
```

## License

MIT
