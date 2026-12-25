# Architecture

## Requirements that shape everything

- **Correctness:** zero double sales under any load.
- **No leakage:** zero seats stuck in `HELD` forever. A leaked seat is lost revenue that nobody notices.

These two pull against each other. Fear double sales too much and holds are kept aggressively and released reluctantly, which leaks inventory; fear leaks too much and holds are released eagerly, racing the payment that was about to succeed. Most of the design below is a negotiation between them.

The shape of the load matters more than its volume: at sales open, 200,000 people try to buy 4,000 seats within seconds. The system's real job is to refuse about 99% of requests **cheaply and correctly**, without letting doomed requests take a database connection or a lock that a winning request needs.

## Components

| Component | Responsibility |
|---|---|
| API (Fastify) | HTTP + Socket.IO. Stateless (JWT access tokens, bus fan-out), so it scales horizontally. |
| Worker | Same codebase, separate process and event loop: outbox dispatch, hold sweeping, payment reconciliation, maintenance. Run exactly one. |
| PostgreSQL | The only source of truth. Every lock, every invariant, every money movement. |
| Redis (optional) | Seat-map cache, stampede locks, rate limits, the fast-reject bitmap, event bus. Never authoritative. |
| Gateway | Razorpay, or a local mock with the same contract and signature schemes. |

Modules (`server/src/modules/*`) talk through services and never read each other's tables, so the inventory module could be extracted first if a team ever owned it, communicating through the outbox. A single deployable is deliberate: the core operation touches inventory, booking and payment atomically, and splitting them into services would turn one PostgreSQL transaction into a saga with compensations.

## The data model

A **seat** is physical (row F, seat 12 exists whether or not there is a show tonight). A **seat_inventory** row is the sellable unit, one per (seat, schedule), created when a schedule is published by one set-based `INSERT ... SELECT ... ON CONFLICT DO NOTHING`. Everything that contends lives in `seat_inventory`.

```
AVAILABLE --hold--> HELD --payment confirmed--> SOLD --cancellation--> AVAILABLE
    ^                 |
    +--expiry / release / failed payment
AVAILABLE <--admin--> BLOCKED   (house seats, broken seats; outside the sales flow)
```

The hold **is** the inventory row (`status = HELD`, `hold_id`, `held_until`), not a Redis key: Redis expiry is lazy, not durable by default, and not transactional with a payment that may commit in the same microsecond.

Invariants enforced by the database itself (the `hardening` migration):

- `UNIQUE (schedule_id, seat_id)`: one inventory row per seat per show, so a double sale is structurally impossible. A partial unique index on SOLD rows documents it and survives a refactor of the base constraint.
- `chk_hold_consistency`: HELD if and only if `hold_id` and `held_until` are set.
- `chk_sold_consistency`: SOLD if and only if a (unique) `booking_item_id` is set.
- Money is never negative, payments and refunds are never zero, `sold_seats <= total_seats`, a show ends after it starts and goes on sale before it starts.
- `audit_log` rejects UPDATE and DELETE via a trigger.
- An `AFTER INSERT` trigger on `outbox_event` issues `pg_notify('tf_outbox')`, delivered only if the transaction commits.

Money is integer paise; ids are BIGINT; every timestamp is `timestamptz`.

## The hold path

```
POST /api/v1/holds  { scheduleId, seatIds }          Idempotency-Key: <uuid>
  1. requireAuth, requireVerifiedEmail                ~1 ms   (JWT, algorithm pinned)
  2. rate limit, by user                              ~1 ms   (sliding window, Lua)
  3. idempotency claim                                ~2 ms   (INSERT ... ON CONFLICT DO NOTHING)
  4. fast-reject bitmap                               ~1 ms   (taken seat: 409, no DB connection)
  5. BEGIN (READ COMMITTED)
       set_config('lock_timeout', '5s', true)                 (fail fast: 409 BUSY)
       pg_advisory_xact_lock(user)                            (per-user quota, race-free)
       SELECT ... FROM seat_inventory ... ORDER BY id FOR UPDATE OF si
       decide: AVAILABLE, or HELD with held_until <= now()   (expired holds reclaimed inline)
       INSERT seat_hold; UPDATE seat_inventory ... WHERE <predicate repeated>
       INSERT outbox_event 'seats.changed'                    (NOTIFY fires on commit)
     COMMIT
  6. 201 { holdId, expiresAt, serverTime, seats, totalMinor }
```

Why each choice:

- **A transaction alone is not enough.** Under READ COMMITTED a plain `SELECT` takes no lock, so two transactions both read AVAILABLE. `FOR UPDATE` takes an exclusive row lock, and a waiter that wakes up re-reads the committed row (EvalPlanQual), so it sees HELD and fails cleanly.
- **`ORDER BY id` is the deadlock prevention.** A transaction waiting for row X holds only rows with smaller ids, so no cycle can form in the wait-for graph (resource ordering, the dining-philosophers fix). Mutation-checked: locking in request order produced 16 deadlocks in the test; `ORDER BY id`, zero.
- **`FOR UPDATE OF si`** locks inventory rows only, not the joined seat catalogue rows.
- **Pessimistic, not SERIALIZABLE.** SSI detects conflicts optimistically and aborts with 40001; when most transactions conflict, they abort, retry and re-contend. See [benchmarks.md](benchmarks.md): the real answer depends on the shape of contention.
- **Expired holds are reclaimed inline**, so the sweeper is a garbage collector, not a correctness dependency. Every reader (seat map, dashboard, availability checks) treats `held_until <= now()` as free.
- **No network call inside a transaction.** A Redis or HTTP call inside the critical section holds row locks for someone else's latency.

### Best available

Runs of adjacent free seats come from gaps-and-islands (`seat_number - ROW_NUMBER()` is constant along an unbroken run). Runs are tiled into non-overlapping windows, centred first. PostgreSQL forbids `FOR UPDATE` alongside window functions, so each candidate window is then locked with `FOR UPDATE SKIP LOCKED` in its own short transaction: a request that finds a window partly claimed moves on immediately instead of queueing (a lock convoy). Candidates after the best one are shuffled so simultaneous requests spread across the venue.

## The global lock order

Every path that locks more than one kind of row follows this order. A path that would need an earlier lock after a later one uses `SKIP LOCKED` instead of waiting.

1. per-user advisory lock (hold acquisition only)
2. `seat_hold` row
3. `payment` row
4. `booking` row
5. `seat_inventory` rows, always `ORDER BY id`

| Path | Locks |
|---|---|
| Acquire hold | 1, 5 |
| Release / force-release | 2, 4, 5 |
| Create checkout | 2 |
| Confirm payment | 2, 3, 4, 5 |
| Cancel booking | 4, 5 |
| Block / unblock seats | 5 |
| Hold sweeper | 2 then 5, both `SKIP LOCKED` (never waits) |

The sweeper is the subtle one. Locking seats first and holds second (as a naive sweeper does) deadlocks against a confirmation that locks the hold and then the seats, exactly when a hold expires during payment. Hold-first with `SKIP LOCKED` means a hold that is being confirmed is simply skipped: the paying customer wins ties, and the sweeper never waits on anyone.

## The seat map read path

The hottest read in the system: everyone is on it during a rush, and it is the largest payload.

- **Static and volatile are split.** The layout (positions, labels, sections; immutable once published) is cached for an hour, in Redis and in a small in-process L1. The status is one character per seat (`A`/`H`/`S`/`B`), built by `string_agg` in a single query using the database clock, cached for 3 seconds.
- **Stampede protection.** When the 3-second entry expires, one request takes a `SET NX` lock and rebuilds; the rest are served a 60-second stale copy.
- **Freshness comes from WebSocket deltas,** not the cache. The status snapshot is the re-sync point after any gap.
- **The fast-reject bitmap** (1 bit per seat) is re-baselined from each snapshot and updated from bus events. It can only refuse, never grant, so a stale bit costs at most a retry.

## Realtime

```
hold commits ─▶ outbox row ─▶ NOTIFY tf_outbox ─▶ worker dispatches ─▶ bus (Redis or NOTIFY tf_events)
   ─▶ every API node ─▶ coalesce per seat for 100 ms ─▶ emit to its OWN sockets (io.local) ─▶ canvas
```

- No Socket.IO adapter: each node receives every bus event and emits only to local sockets, so nothing is delivered twice.
- Deltas carry `seat_inventory.version`; the client ignores a delta older than one it has applied.
- Each batch carries a per-room sequence number. Slow clients (deep send buffer) are skipped instead of buffered without bound; on their next message they see the gap and re-fetch the snapshot. Clients also re-subscribe and re-sync on every reconnect, and the server asks everyone to re-sync after a bus reconnect.
- Websocket-only transport means no sticky sessions behind the load balancer.

## Payments

**Never trust the client about money.** The checkout request carries a hold id, not an amount; the server computes the total from its own inventory rows and creates the gateway order for that amount.

Three independent paths converge on one idempotent `confirmBooking`:

| Path | Speed | Reliability |
|---|---|---|
| Browser callback (`POST /payments/verify`, HMAC of `order|payment`) | immediate | poor: tabs close, trains enter tunnels |
| Gateway webhook (HMAC over the **raw** body) | seconds | retried by the gateway |
| Reconciler (pull: asks the gateway about every stale CREATED order) | minutes | the safety net under both |

`confirmBooking` fetches the gateway's own record first (a signature proves authenticity, not current state), then locks hold, payment, booking and seats in order. Under the lock it decides:

| Situation | Outcome |
|---|---|
| Already confirmed by this payment | replay (the second caller of the dual path) |
| Already confirmed by a different payment (two tabs) | refund the duplicate |
| Booking failed or cancelled already | refund (never resurrect it: its seats may be someone else's) |
| Already refunded at the gateway | fail the booking, release the seats |
| Captured amount or currency differs | refund, fail the booking, release the seats |
| Some seats no longer held by this hold | refund, fail the booking, release what is left |
| Otherwise | HELD -> SOLD paired with booking items, tickets issued, outbox events |

Refunds are two-phase: the PENDING refund row and its outbox event commit with the decision; the worker executes it against the gateway outside any transaction, idempotent on a deterministic key (`orphan-<payment>`, `cancel-<booking>`). Errors for refund outcomes are raised only after the commit, so the refund intent is never rolled back with them.

The failure matrix:

| Failure | Detected by | Resolution |
|---|---|---|
| Browser closes after paying | webhook | webhook confirms |
| Webhook never arrives | reconciler | confirms from the gateway's record |
| Crash mid-confirmation | transaction rollback | webhook retry or reconciler confirms |
| Crash after commit, before the response | idempotency key / replay | client retry replays |
| Paid, but the seats were reclaimed | confirmation check | auto-refund |
| Hold expired during payment | sweeper (booking FAILED) + confirmation | auto-refund |
| Duplicate webhook | `webhook_event` unique id + idempotent confirm | acknowledged, no change |
| Two payments for one booking | confirmation | the second is refunded |
| Gateway down at checkout | 503 to the user | no order; Pay can be pressed again until the hold expires |
| Gateway down during a webhook | 5xx to the gateway | it delivers the event again |
| Worker dies after a refund, before recording it | outbox retry | the gateway returns the refund it already made |
| Redis down | nothing | confirmation never touches Redis |

## Idempotency

`Idempotency-Key` on every endpoint that creates something or moves money. The key is claimed with `INSERT ... ON CONFLICT DO NOTHING`, so the unique constraint arbitrates concurrent claims. States: absent (proceed), IN_PROGRESS (409 + Retry-After), COMPLETED (replay the stored response with `Idempotent-Replay: true`). The same key with a different body is refused. A 5xx releases the key (the outcome is unknown), and so does a 409 `BUSY` or `CONFLICT_RETRY`, which asks the client to try again; any other 4xx is stored (a taken seat will be taken again). IN_PROGRESS carries a 60-second lease, so a key whose owner crashed is taken over instead of returning 409 for a day.

## Identity

- Argon2id (19 MiB, t=2, p=1). Login burns the same hash time for unknown emails, so timing cannot enumerate accounts.
- Access token: HS256 JWT, 15 minutes, issuer and audience checked, algorithm pinned, kept only in browser memory.
- Refresh token: 256 random bits in an httpOnly, SameSite=Strict cookie scoped to `/api/v1/auth`, stored hashed. Rotation is a conditional update; presenting a rotated token revokes the whole family. The SPA serialises refreshes across tabs with the Web Locks API, so legitimate users never trip reuse detection.
- A readable `tf_session=1` cookie (no secret) tells the SPA whether a session is worth restoring.
- Holds and checkout require a verified email (stateless HMAC link with its own secret).

## Operations

- `/health/live` never checks dependencies (restarting a process does not fix someone else's database); `/health/ready` checks PostgreSQL and reports Redis as "degraded", still 200.
- `/metrics` (Prometheus, not routed publicly): hold outcomes, hold transaction time, 40001 retries, payment outcomes, deadlocks (should be zero forever), socket counts, dropped deltas, hold conversion.
- The worker writes a heartbeat row; the dashboard and the container health check read it. Outbox events back off exponentially and dead-letter after ten attempts, visible in Ops with a retry button.
- A counter audit compares `sold_seats` with the real count every five minutes and logs drift loudly.
- Graceful shutdown closes sockets, drains in-flight HTTP requests, then closes the bus, cache and pool. `dumb-init` is PID 1 in the images so SIGTERM actually arrives.
- Behind PgBouncer (transaction mode): node-postgres uses unnamed statements and advisory locks are transaction-scoped, so both are safe; `LISTEN` connections and migrations use `DATABASE_DIRECT_URL`.
