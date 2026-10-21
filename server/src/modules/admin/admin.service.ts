import type { AdminBookingRow, AdminScheduleRow, AuditEntry, OpsStatus, Page, ScheduleDashboard, SeatOperationInput } from "@ticketforge/shared";
import { ConflictError, NotFoundError } from "../../errors.js";
import { db, transaction } from "../../infra/db.js";
import { kv } from "../../infra/kv.js";
import { enqueue, seatsChanged } from "../../infra/outbox.js";
import { connectedSockets } from "../../realtime/socket.js";
import { toSummary } from "../booking/booking.service.js";
import { audit } from "./audit.js";

type Actor = { id: bigint; ip?: string };

export async function listSchedules(): Promise<AdminScheduleRow[]> {
  const rows = await db.$queryRaw<
    Array<{ id: bigint; title: string; venue: string; city: string; starts_at: Date; sales_open_at: Date; status: AdminScheduleRow["status"]; total_seats: number; sold_seats: number; revenue: bigint }>
  >`
    SELECT es.id, e.title, v.name AS venue, v.city, es.starts_at, es.sales_open_at, es.status::text AS status,
           es.total_seats, es.sold_seats,
           COALESCE((SELECT SUM(si.price_minor) FROM seat_inventory si WHERE si.schedule_id = es.id AND si.status = 'SOLD'), 0)::bigint AS revenue
      FROM event_schedule es
      JOIN event e ON e.id = es.event_id
      JOIN venue v ON v.id = es.venue_id
     ORDER BY (es.status = 'DRAFT') DESC, es.starts_at ASC
     LIMIT 200`;
  return rows.map((r) => ({
    scheduleId: r.id.toString(),
    title: r.title,
    venue: r.venue,
    city: r.city,
    startsAt: r.starts_at.toISOString(),
    salesOpenAt: r.sales_open_at.toISOString(),
    status: r.status,
    totalSeats: r.total_seats,
    soldSeats: r.sold_seats,
    revenueMinor: Number(r.revenue),
  }));
}

/**
 * Live operational view of one schedule. ONE pass over the inventory with FILTER aggregates instead
 * of six COUNT queries: a dashboard polled every few seconds by several admins mid-rush is real load.
 *
 * Hold conversion is the metric to watch: error rates say requests failed; conversion says requests
 * succeeded and people still did not buy, which is how a broken checkout shows up first.
 */
export async function getDashboard(scheduleId: bigint): Promise<ScheduleDashboard> {
  const schedule = await db.eventSchedule.findUnique({ where: { id: scheduleId }, select: { startsAt: true, soldSeats: true, event: { select: { title: true } } } });
  if (!schedule) throw new NotFoundError("Schedule");

  const [[seats], [conversion], activeHolds, topHolders] = await Promise.all([
    db.$queryRaw<Array<{ total: bigint; available: bigint; held: bigint; sold: bigint; blocked: bigint; revenue: bigint }>>`
      SELECT COUNT(*) AS total,
             COUNT(*) FILTER (WHERE status = 'AVAILABLE' OR (status = 'HELD' AND held_until <= now())) AS available,
             COUNT(*) FILTER (WHERE status = 'HELD' AND held_until > now()) AS held,
             COUNT(*) FILTER (WHERE status = 'SOLD') AS sold,
             COUNT(*) FILTER (WHERE status = 'BLOCKED') AS blocked,
             COALESCE(SUM(price_minor) FILTER (WHERE status = 'SOLD'), 0)::bigint AS revenue
        FROM seat_inventory WHERE schedule_id = ${scheduleId}`,
    db.$queryRaw<Array<{ holds: bigint; converted: bigint; expired: bigint; released: bigint }>>`
      SELECT COUNT(*) AS holds,
             COUNT(*) FILTER (WHERE status = 'CONVERTED') AS converted,
             COUNT(*) FILTER (WHERE status = 'EXPIRED' OR (status = 'ACTIVE' AND expires_at <= now())) AS expired,
             COUNT(*) FILTER (WHERE status = 'RELEASED') AS released
        FROM seat_hold WHERE schedule_id = ${scheduleId} AND created_at > now() - interval '1 hour'`,
    db.seatHold.findMany({
      where: { scheduleId, status: "ACTIVE", expiresAt: { gt: new Date() } },
      orderBy: { expiresAt: "asc" },
      take: 50,
      select: { id: true, seatCount: true, expiresAt: true, user: { select: { email: true } }, booking: { select: { payments: { where: { status: "CREATED" }, select: { id: true } } } } },
    }),
    // Holds per account: the scalper signal no error metric would show.
    db.$queryRaw<Array<{ email: string; holds: bigint; seats: bigint }>>`
      SELECT u.email, COUNT(*) AS holds, COALESCE(SUM(h.seat_count), 0)::bigint AS seats
        FROM seat_hold h JOIN "user" u ON u.id = h.user_id
       WHERE h.schedule_id = ${scheduleId} AND h.created_at > now() - interval '1 hour'
       GROUP BY u.email ORDER BY COUNT(*) DESC LIMIT 5`,
  ]);

  const holds = Number(conversion?.holds ?? 0);
  const sold = Number(seats?.sold ?? 0);
  return {
    scheduleId: scheduleId.toString(),
    title: schedule.event.title,
    startsAt: schedule.startsAt.toISOString(),
    seats: {
      total: Number(seats?.total ?? 0),
      available: Number(seats?.available ?? 0),
      held: Number(seats?.held ?? 0),
      sold,
      blocked: Number(seats?.blocked ?? 0),
    },
    revenueMinor: Number(seats?.revenue ?? 0),
    lastHour: {
      holds,
      converted: Number(conversion?.converted ?? 0),
      expired: Number(conversion?.expired ?? 0),
      released: Number(conversion?.released ?? 0),
      conversionRate: holds > 0 ? Number(conversion?.converted ?? 0) / holds : null,
    },
    counterDrift: schedule.soldSeats - sold,
    activeHolds: activeHolds.map((h) => ({
      holdId: h.id.toString(),
      user: h.user.email,
      seatCount: h.seatCount,
      expiresAt: h.expiresAt.toISOString(),
      paymentInFlight: (h.booking?.payments.length ?? 0) > 0,
    })),
    holdsPerUserTop: topHolders.map((t) => ({ user: t.email, holds: Number(t.holds), seats: Number(t.seats) })),
    serverTime: new Date().toISOString(),
  };
}

/**
 * Block seats (house seats, broken seats, production holds). A status outside the sales flow, so
 * nobody fakes it with a permanent fake booking that corrupts revenue reporting. Only free seats can
 * be blocked; same lock discipline as every other path (ORDER BY id).
 */
export async function blockSeats(scheduleId: bigint, input: SeatOperationInput, actor: Actor) {
  const seatIds = [...new Set(input.seatIds)].map(BigInt);
  return transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ id: bigint; seat_id: bigint; free: boolean }>>`
      SELECT id, seat_id, (status = 'AVAILABLE' OR (status = 'HELD' AND held_until <= now())) AS free
        FROM seat_inventory WHERE schedule_id = ${scheduleId} AND seat_id = ANY(${seatIds}::bigint[])
       ORDER BY id FOR UPDATE`;
    const notFree = rows.filter((r) => !r.free);
    if (rows.length !== seatIds.length) throw new NotFoundError("Seat");
    if (notFree.length > 0) throw new ConflictError("Only available seats can be blocked", { seatIds: notFree.map((r) => r.seat_id.toString()) }, "SEATS_NOT_FREE");
    const updated = await tx.$queryRaw<Array<{ seat_id: bigint; version: number }>>`
      UPDATE seat_inventory
         SET status = 'BLOCKED', hold_id = NULL, held_until = NULL, version = version + 1, updated_at = now()
       WHERE id = ANY(${rows.map((r) => r.id)}::bigint[])
      RETURNING seat_id, version`;
    await enqueue(tx, seatsChanged(scheduleId, updated, "B"));
    await audit(tx, { actorId: actor.id, action: "SEATS_BLOCK", entityType: "event_schedule", entityId: scheduleId.toString(), after: { seatIds: input.seatIds, reason: input.reason }, ipAddress: actor.ip });
    return { blocked: updated.length };
  });
}

export async function unblockSeats(scheduleId: bigint, input: SeatOperationInput, actor: Actor) {
  const seatIds = [...new Set(input.seatIds)].map(BigInt);
  return transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ id: bigint }>>`
      SELECT id FROM seat_inventory
       WHERE schedule_id = ${scheduleId} AND seat_id = ANY(${seatIds}::bigint[]) AND status = 'BLOCKED'
       ORDER BY id FOR UPDATE`;
    const updated = await tx.$queryRaw<Array<{ seat_id: bigint; version: number }>>`
      UPDATE seat_inventory SET status = 'AVAILABLE', version = version + 1, updated_at = now()
       WHERE id = ANY(${rows.map((r) => r.id)}::bigint[]) AND status = 'BLOCKED'
      RETURNING seat_id, version`;
    if (updated.length > 0) await enqueue(tx, seatsChanged(scheduleId, updated, "A"));
    await audit(tx, { actorId: actor.id, action: "SEATS_UNBLOCK", entityType: "event_schedule", entityId: scheduleId.toString(), after: { seatIds: input.seatIds, reason: input.reason }, ipAddress: actor.ip });
    return { unblocked: updated.length };
  });
}

export async function searchBookings(q: string | undefined): Promise<AdminBookingRow[]> {
  const term = q?.trim();
  const rows = await db.booking.findMany({
    where: term
      ? { OR: [{ reference: { contains: term.toUpperCase() } }, { user: { email: { contains: term.toLowerCase() } } }] }
      : {},
    orderBy: { id: "desc" },
    take: 50,
    select: {
      id: true,
      reference: true,
      status: true,
      totalMinor: true,
      currency: true,
      createdAt: true,
      confirmedAt: true,
      cancelledAt: true,
      scheduleId: true,
      _count: { select: { items: true } },
      schedule: { select: { startsAt: true, event: { select: { title: true } }, venue: { select: { name: true, city: true } } } },
      user: { select: { fullName: true, email: true } },
    },
  });
  return rows.map((r) => ({ ...toSummary(r), customer: { name: r.user.fullName, email: r.user.email } }));
}

export async function listAuditLog(cursor: bigint | undefined, limit: number): Promise<Page<AuditEntry>> {
  const rows = await db.auditLog.findMany({
    where: cursor ? { id: { lt: cursor } } : {},
    orderBy: { id: "desc" },
    take: limit + 1,
  });
  const actorIds = [...new Set(rows.map((r) => r.actorId).filter((id): id is bigint => id !== null))];
  const actors = new Map((await db.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, email: true } })).map((u) => [u.id.toString(), u.email]));
  const page = rows.slice(0, limit);
  return {
    items: page.map((r) => ({
      id: r.id.toString(),
      actor: r.actorId ? (actors.get(r.actorId.toString()) ?? r.actorId.toString()) : null,
      action: r.action,
      entityType: r.entityType,
      entityId: r.entityId,
      before: r.before,
      after: r.after,
      ipAddress: r.ipAddress,
      createdAt: r.createdAt.toISOString(),
    })),
    nextCursor: rows.length > limit ? page[page.length - 1]!.id.toString() : null,
  };
}

export async function opsStatus(): Promise<OpsStatus> {
  const [beat, [outbox], deadLetters, pendingRefunds, cacheHealthy] = await Promise.all([
    db.workerHeartbeat.findUnique({ where: { name: "worker" } }),
    db.$queryRaw<Array<{ pending: bigint; dead: bigint; oldest: Date | null }>>`
      SELECT COUNT(*) FILTER (WHERE processed_at IS NULL AND dead_lettered_at IS NULL) AS pending,
             COUNT(*) FILTER (WHERE dead_lettered_at IS NOT NULL AND processed_at IS NULL) AS dead,
             MIN(created_at) FILTER (WHERE processed_at IS NULL AND dead_lettered_at IS NULL) AS oldest
        FROM outbox_event`,
    db.outboxEvent.findMany({ where: { deadLetteredAt: { not: null }, processedAt: null }, orderBy: { id: "desc" }, take: 20 }),
    db.refund.count({ where: { status: "PENDING" } }),
    kv().ping(),
  ]);
  const now = Date.now();
  return {
    worker: {
      lastBeatAt: beat?.beatAt.toISOString() ?? null,
      ageSeconds: beat ? Math.round((now - beat.beatAt.getTime()) / 1000) : null,
      info: (beat?.info as Record<string, unknown> | null) ?? null,
    },
    outbox: {
      pending: Number(outbox?.pending ?? 0),
      deadLettered: Number(outbox?.dead ?? 0),
      oldestPendingAgeSeconds: outbox?.oldest ? Math.round((now - outbox.oldest.getTime()) / 1000) : null,
    },
    deadLetters: deadLetters.map((d) => ({ id: d.id.toString(), eventType: d.eventType, attempts: d.attempts, lastError: d.lastError, createdAt: d.createdAt.toISOString() })),
    pendingRefunds,
    realtime: { connectedSockets: connectedSockets() },
    cache: { backend: kv().backend, healthy: cacheHealthy },
  };
}

/** Put a dead-lettered event back in the queue after a human has fixed the cause. */
export async function retryDeadLetter(id: bigint, actor: Actor) {
  return transaction(async (tx) => {
    const updated = await tx.outboxEvent.updateMany({
      where: { id, deadLetteredAt: { not: null }, processedAt: null },
      data: { deadLetteredAt: null, attempts: 0, availableAt: new Date(), lockedUntil: null },
    });
    if (updated.count === 0) throw new NotFoundError("Dead-lettered event");
    await audit(tx, { actorId: actor.id, action: "OUTBOX_RETRY", entityType: "outbox_event", entityId: id.toString(), ipAddress: actor.ip });
    return { requeued: true };
  });
}
