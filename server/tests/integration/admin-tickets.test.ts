import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, sqlState } from "../../src/infra/db.js";
import { confirmBooking } from "../../src/modules/booking/confirm.service.js";
import { cancelBooking } from "../../src/modules/booking/cancel.service.js";
import { signQrPayload } from "../../src/modules/ticket/qr.js";
import { bearer, createUser, holdAndCheckout, idemKey, mockGateway, seedSchedule, testApp } from "../factories.js";

type TestUser = { id: bigint; role: "USER" | "ADMIN"; emailVerifiedAt: Date | null };

async function confirmedBooking(seats: number) {
  const { scheduleId, seatIds, admin } = await seedSchedule({ rows: 1, seatsPerRow: 10 });
  const user = await createUser();
  const { checkout } = await holdAndCheckout({ scheduleId, seatIds: seatIds.slice(0, seats), userId: user.id });
  const { payment } = await (await mockGateway()).simulatePayment(checkout.gatewayOrderId, "success");
  await confirmBooking({ gatewayOrderId: checkout.gatewayOrderId, gatewayPaymentId: payment.id, source: "client" });
  const tickets = await db.ticket.findMany({ where: { bookingId: BigInt(checkout.bookingId) }, orderBy: { id: "asc" } });
  return { scheduleId, seatIds, admin, user, bookingId: BigInt(checkout.bookingId), tickets };
}

describe("admin surface and ticket scanning", () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await testApp();
  });
  afterAll(async () => {
    await app.close();
  });

  const api = async (user: TestUser | null, method: "GET" | "POST", url: string, payload?: object) =>
    app.inject({ method, url: `/api/v1${url}`, headers: user ? await bearer(user) : {}, ...(payload ? { payload } : {}) });
  const scan = (admin: TestUser, payload: string) => api(admin, "POST", "/admin/tickets/scan", { payload });

  it("admits a ticket once, warns on the second scan and alerts on a forgery", async () => {
    const { admin, tickets } = await confirmedBooking(1);
    const payload = tickets[0]!.qrPayload;

    expect((await scan(admin, payload)).json()).toMatchObject({ valid: true, seatLabel: "Main A1" });
    expect(await db.auditLog.count({ where: { action: "TICKET_SCAN" } })).toBe(1);
    expect((await scan(admin, payload)).json()).toMatchObject({ valid: false, severity: "warning" });

    const forged = signQrPayload({ bookingId: 1n, itemId: 1n, scheduleId: 1n }).replace(/\.[^.]+$/, ".AAAAAAAAAAAAAAAAAAAAAA");
    expect((await scan(admin, forged)).json()).toMatchObject({ valid: false, severity: "alert" });
  });

  it("lets exactly one of two simultaneous scans of a screenshot through", async () => {
    const { admin, tickets } = await confirmedBooking(1);
    const results = await Promise.all([scan(admin, tickets[0]!.qrPayload), scan(admin, tickets[0]!.qrPayload), scan(admin, tickets[0]!.qrPayload)]);
    expect(results.filter((r) => r.json().valid === true)).toHaveLength(1);
  });

  it("refuses tickets of a cancelled booking", async () => {
    const { admin, user, bookingId, tickets } = await confirmedBooking(1);
    await cancelBooking({ bookingId, actorId: user.id });
    expect((await scan(admin, tickets[0]!.qrPayload)).json()).toMatchObject({ valid: false, reason: "Ticket was cancelled" });
  });

  it("keeps the admin API to admins", async () => {
    expect((await api(null, "GET", "/admin/schedules")).statusCode).toBe(401);
    expect((await api(await createUser(), "GET", "/admin/schedules")).statusCode).toBe(403);
    expect((await api(await createUser({ role: "ADMIN" }), "GET", "/admin/schedules")).statusCode).toBe(200);
  });

  it("blocks and unblocks seats with an audit trail", async () => {
    const { scheduleId, seatIds, admin } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    const block = await api(admin, "POST", `/admin/schedules/${scheduleId}/seats/block`, { seatIds: [seatIds[0]!.toString()], reason: "Broken seat" });
    expect(block.json()).toEqual({ blocked: 1 });

    const buyer = await createUser();
    const attempt = await app.inject({
      method: "POST",
      url: "/api/v1/holds",
      headers: { ...(await bearer(buyer)), "idempotency-key": idemKey() },
      payload: { scheduleId: scheduleId.toString(), seatIds: [seatIds[0]!.toString()] },
    });
    expect(attempt.statusCode).toBe(409);

    await api(admin, "POST", `/admin/schedules/${scheduleId}/seats/unblock`, { seatIds: [seatIds[0]!.toString()], reason: "Repaired" });
    expect(await db.seatInventory.count({ where: { scheduleId, status: "AVAILABLE" } })).toBe(5);
    expect((await db.auditLog.findMany({ select: { action: true } })).map((a) => a.action)).toEqual(expect.arrayContaining(["SEATS_BLOCK", "SEATS_UNBLOCK"]));
  });

  it("refuses to force-release a hold with a payment in flight, and audits a release", async () => {
    const { scheduleId, seatIds, admin } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    const paying = await createUser();
    const { hold } = await holdAndCheckout({ scheduleId, seatIds: [seatIds[0]!], userId: paying.id });
    const refused = await api(admin, "POST", `/admin/holds/${hold.holdId}/release`);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe("PAYMENT_IN_FLIGHT");

    const browsing = await createUser();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/holds",
      headers: { ...(await bearer(browsing)), "idempotency-key": idemKey() },
      payload: { scheduleId: scheduleId.toString(), seatIds: [seatIds[1]!.toString()] },
    });
    const released = await api(admin, "POST", `/admin/holds/${res.json().holdId}/release`);
    expect(released.json()).toEqual({ released: 1 });
    expect(await db.auditLog.count({ where: { action: "HOLD_FORCE_RELEASE" } })).toBe(1);
  });

  it("keeps the audit log append-only at the database level", async () => {
    const { admin } = await seedSchedule({ rows: 1, seatsPerRow: 2 });
    expect(await db.auditLog.count()).toBeGreaterThan(0);
    const attempt = await db.$executeRaw`UPDATE audit_log SET action = 'TAMPERED'`.catch((err: unknown) => err);
    expect(sqlState(attempt)).toBe("42501");
    const deletion = await db.$executeRaw`DELETE FROM audit_log`.catch((err: unknown) => err);
    expect(sqlState(deletion)).toBe("42501");
    const log = (await api(admin, "GET", "/admin/audit-log?limit=50")).json();
    expect(log.items.map((i: { action: string }) => i.action)).toContain("SCHEDULE_PUBLISH");
  });

  it("reports live numbers on the dashboard", async () => {
    const { scheduleId, admin } = await confirmedBooking(3);
    const dashboard = (await api(admin, "GET", `/admin/schedules/${scheduleId}/dashboard`)).json();
    expect(dashboard.seats).toMatchObject({ total: 10, sold: 3, available: 7, held: 0 });
    expect(dashboard.revenueMinor).toBe(150_000);
    expect(dashboard.lastHour).toMatchObject({ holds: 1, converted: 1, conversionRate: 1 });
    expect(dashboard.counterDrift).toBe(0);

    const ops = (await api(admin, "GET", "/admin/ops")).json();
    expect(ops.cache.backend).toBe("memory");
    expect(ops.outbox.pending).toBeGreaterThan(0);
  });

  it("accepts the longest section name and refuses one its seat labels cannot hold", async () => {
    const admin = await createUser({ role: "ADMIN" });
    const create = (name: string) => api(admin, "POST", "/admin/venues", { name: "Long Hall", city: "Pune", address: "MG Road", sections: [{ name, rows: 40, seatsPerRow: 60 }] });
    expect((await create("x".repeat(35))).statusCode).toBeLessThan(300);
    expect((await create("x".repeat(36))).statusCode).toBe(400);
  });

  it("creates a venue, an event and a schedule, then publishes it", async () => {
    const admin = await createUser({ role: "ADMIN" });
    const venue = await api(admin, "POST", "/admin/venues", { name: "Studio 9", city: "Indore", address: "MG Road", sections: [{ name: "Floor", rows: 3, seatsPerRow: 8 }] });
    expect(venue.json().capacity).toBe(24);
    const event = await api(admin, "POST", "/admin/events", { title: "Studio Sessions", description: "An intimate acoustic night.", category: "music" });
    const startsAt = new Date(Date.now() + 5 * 86_400_000);
    const schedule = await api(admin, "POST", "/admin/schedules", {
      eventId: event.json().id,
      venueId: venue.json().id,
      startsAt: startsAt.toISOString(),
      endsAt: new Date(startsAt.getTime() + 7_200_000).toISOString(),
      salesOpenAt: new Date().toISOString(),
      ticketTypes: [{ name: "Floor", priceMinor: 99_900, colorHex: "#22aa88" }],
    });
    const { scheduleId } = schedule.json();
    const setup = (await api(admin, "GET", `/admin/schedules/${scheduleId}/setup`)).json();
    const publish = await api(admin, "POST", `/admin/schedules/${scheduleId}/publish`, {
      sectionPricing: [{ sectionId: setup.sections[0].id, ticketTypeId: setup.ticketTypes[0].id }],
    });
    expect(publish.json()).toEqual({ scheduleId, totalSeats: 24 });
    const listed = (await api(null, "GET", "/events?city=Indore")).json();
    expect(listed.items[0]).toMatchObject({ title: "Studio Sessions", fromPriceMinor: 99_900 });
  });
});
