# HTTP API

Base path `/api/v1`. JSON in and out. Ids are decimal strings (BIGINT). Money is integer paise.

Errors always look like:

```json
{ "error": { "code": "SEATS_UNAVAILABLE", "message": "Some of those seats were just taken", "details": { "unavailableSeatIds": ["760"] }, "requestId": "..." } }
```

`requestId` is also in the `X-Request-Id` header: quote it when reporting a problem.

Status codes mean something: **409** the request was fine but the world disagrees (seat taken, limit reached, in progress), **410** the reservation existed and expired, **402** a payment outcome, **404** for both "does not exist" and "not yours" (never 403 for other people's resources), **429** rate limited with `Retry-After`.

Endpoints marked **idem** require an `Idempotency-Key` header (16-120 characters, e.g. a UUID). Retrying with the same key and body replays the first response with `Idempotent-Replay: true`; the same key with a different body is refused. A 5xx, `BUSY` or `CONFLICT_RETRY` response is not stored, so the same key can be tried again.

## Auth

| Method | Path | Notes |
|---|---|---|
| POST | `/auth/register` | `{ email, password (12+), fullName }`. Sets the refresh cookie. 409 `EMAIL_TAKEN`. |
| POST | `/auth/login` | `{ email, password }`. Same message for unknown email and wrong password. |
| POST | `/auth/refresh` | Uses the `tf_refresh` cookie (httpOnly, path `/api/v1/auth`). Rotates it; replaying an old one revokes the family. |
| POST | `/auth/logout` | Revokes the session family. 204. |
| GET | `/auth/me` | Current user. |
| POST | `/auth/verify-email` | `{ token }` from the emailed link. |
| POST | `/auth/resend-verification` | Rate limited to 3 per hour. |

Access tokens go in `Authorization: Bearer <token>` (15 minutes). Holds and checkout also require a verified email (403 `EMAIL_NOT_VERIFIED`).

## Catalog

| Method | Path | Notes |
|---|---|---|
| GET | `/events` | `q, city, category, from, to, cursor, limit`. Keyset-paginated: `{ items, nextCursor }`. Availability is a coarse bucket, never a count. |
| GET | `/events/cities` | Cities with shows on sale. |
| GET | `/schedules/:id` | Show detail, ticket types, other dates, `serverTime`. |
| GET | `/schedules/:id/seatmap` | `{ layout, status, myHold, serverTime }`. `status` is one character per seat in layout order: `A` available, `H` held, `S` sold, `B` blocked. |
| GET | `/schedules/:id/seatmap/status` | Status string only: the re-sync snapshot after a reconnect. |

## Holds

| Method | Path | Notes |
|---|---|---|
| POST | `/holds` **idem** | `{ scheduleId, seatIds }`. 201 `{ holdId, expiresAt, serverTime, totalMinor, seats }`. 409 `SEATS_UNAVAILABLE` (with ids), `HOLD_LIMIT`, `SEAT_LIMIT`, `SALES_NOT_OPEN`, `BUSY`. |
| POST | `/holds/best-available` **idem** | `{ scheduleId, quantity, ticketTypeId? }`. Adjacent seats, front and centre first. 409 `NO_CONTIGUOUS_SEATS`. |
| GET | `/holds/:id` | Owner only. 410 once expired or used. |
| DELETE | `/holds/:id` | Release. Idempotent. A pending booking on the hold becomes FAILED. |

## Bookings and payments

| Method | Path | Notes |
|---|---|---|
| POST | `/bookings` **idem** | `{ holdId }`. Creates (or returns) the booking and its gateway order: `{ bookingId, reference, totalMinor, provider, keyId, gatewayOrderId, holdExpiresAt, prefill }`. No amount is ever accepted from the client. |
| GET | `/bookings` | The caller's bookings. |
| GET | `/bookings/:id` | Detail with tickets (QR payload only while valid), refunds and a cancellation quote. |
| POST | `/bookings/:id/cancel` **idem** | Tiered refund: 100% with 7+ days notice, 75% with 3-7, 50% with 1-3, closed inside 24 hours. Seats return immediately, tickets are voided. |
| POST | `/payments/verify` | `{ razorpay_order_id, razorpay_payment_id, razorpay_signature }` from Checkout. Signature checked, then the gateway's own record. 402 if the payment cannot become a booking (it is refunded). |
| POST | `/webhooks/razorpay` | `X-Razorpay-Signature` over the raw body; `X-Razorpay-Event-Id` de-duplicated. Handles `payment.captured`, `payment.authorized`, `order.paid`, `payment.failed`, `refund.processed`, `refund.failed`. |
| POST | `/mock-gateway/orders/:orderId/pay` | Mock provider only: `{ outcome: "success" \| "failure" }`. Returns Checkout-shaped fields and schedules a signed webhook to `/webhooks/mock`. |

## Admin (role ADMIN)

| Method | Path | Notes |
|---|---|---|
| GET | `/admin/schedules` | All shows with sold counts and revenue. |
| GET | `/admin/schedules/:id/dashboard` | Seat counts, revenue, hold conversion (1 hour), counter drift, active holds, most active accounts. |
| GET | `/admin/schedules/:id/setup` | Sections and ticket types for publishing. |
| POST | `/admin/venues` | `{ name, city, address, sections: [{ name, rows, seatsPerRow, accessibleRows }] }`. Generates the layout. |
| GET | `/admin/venues` | Venues with sections. |
| POST | `/admin/events` | `{ title, description, category, bannerUrl? }`. |
| POST | `/admin/schedules` | Draft schedule with ticket types. |
| POST | `/admin/schedules/:id/publish` | `{ sectionPricing: [{ sectionId, ticketTypeId }] }`. Materialises inventory, opens sales. Idempotent. |
| POST | `/admin/schedules/:id/seats/block` · `/unblock` | `{ seatIds, reason }`. |
| POST | `/admin/holds/:id/release` | Refused (409 `PAYMENT_IN_FLIGHT`) while a payment is open. |
| GET | `/admin/bookings` · `/admin/bookings/:id` | Search by reference or email. |
| POST | `/admin/bookings/:id/cancel` | `{ reason }`. Overrides the policy window, refunds in full. |
| POST | `/admin/tickets/scan` | `{ payload }`. `{ valid, seatLabel, ... }` or `{ valid: false, reason, severity: warning \| alert }`. |
| GET | `/admin/audit-log` | Keyset-paginated, append-only. |
| GET | `/admin/ops` | Worker heartbeat, outbox depth, dead letters, pending refunds, sockets, cache. |
| POST | `/admin/ops/dead-letters/:id/retry` | Re-queue a dead-lettered event. |

Every admin state change writes the audit log inside its own transaction.

## WebSocket

Socket.IO at `/socket.io`, websocket transport only. Pass the access token as `auth.token` (optional: anonymous sockets may watch seat maps).

| Direction | Event | Payload |
|---|---|---|
| client -> server | `schedule:subscribe` / `schedule:unsubscribe` | schedule id (at most 5 rooms per socket) |
| server -> client | `seats:update` | `{ scheduleId, seq, updates: [[seatId, state, version], ...], at }`, batched every 100 ms |
| server -> client | `seats:resync` | `{ scheduleId }`: fetch the status snapshot again |

Apply a delta only if its version is not older than one already applied for that seat. If `seq` skips, fetch the snapshot.

## Operations (not routed by the reverse proxy)

| Path | Notes |
|---|---|
| `/health/live` | Process is alive. Never checks dependencies. |
| `/health/ready` | PostgreSQL reachable (503 if not); Redis reported as `degraded`, still 200. |
| `/metrics` | Prometheus exposition. |
