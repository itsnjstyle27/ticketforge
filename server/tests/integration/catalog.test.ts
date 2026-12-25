import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../../src/infra/db.js";
import { createEvent, createSchedule, getScheduleSetup, publishSchedule } from "../../src/modules/catalog/schedule.service.js";
import { createVenue } from "../../src/modules/catalog/venue.service.js";
import { acquireHold } from "../../src/modules/inventory/hold.service.js";
import { bearer, createUser, seedSchedule, testApp } from "../factories.js";

describe("catalog and the seat map read path", () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await testApp();
  });
  afterAll(async () => {
    await app.close();
  });

  async function draftSchedule() {
    const admin = await createUser({ role: "ADMIN" });
    const venue = await createVenue({ name: "Hall", city: "Pune", address: "Somewhere 1", sections: [{ name: "A", rows: 4, seatsPerRow: 10, accessibleRows: [] }, { name: "B", rows: 2, seatsPerRow: 10, accessibleRows: [] }] }, { id: admin.id });
    const event = await createEvent({ title: "Draft Show", description: "Not yet on sale.", category: "theatre" }, { id: admin.id });
    const startsAt = new Date(Date.now() + 10 * 86_400_000);
    const { scheduleId } = await createSchedule(
      {
        eventId: event.id,
        venueId: venue.id,
        startsAt: startsAt.toISOString(),
        endsAt: new Date(startsAt.getTime() + 7_200_000).toISOString(),
        salesOpenAt: new Date().toISOString(),
        ticketTypes: [
          { name: "Front", priceMinor: 90_000, colorHex: "#aa0000" },
          { name: "Back", priceMinor: 40_000, colorHex: "#0000aa" },
        ],
      },
      { id: admin.id },
    );
    const setup = await getScheduleSetup(BigInt(scheduleId));
    const pricing = { sectionPricing: setup.sections.map((s, i) => ({ sectionId: s.id, ticketTypeId: setup.ticketTypes[i]!.id })) };
    return { admin, scheduleId: BigInt(scheduleId), pricing };
  }

  it("materialises exactly one inventory row per seat, priced per section", async () => {
    const { admin, scheduleId, pricing } = await draftSchedule();
    const result = await publishSchedule(scheduleId, pricing, { id: admin.id });
    expect(result.totalSeats).toBe(60);
    expect(await db.seatInventory.count({ where: { scheduleId } })).toBe(60);
    const prices = await db.seatInventory.groupBy({ by: ["priceMinor"], where: { scheduleId }, _count: true });
    expect(prices.map((p) => [p.priceMinor, p._count]).sort()).toEqual([
      [40_000, 20],
      [90_000, 40],
    ]);
  });

  it("is idempotent under a double publish, even a simultaneous one", async () => {
    const { admin, scheduleId, pricing } = await draftSchedule();
    const results = await Promise.allSettled([publishSchedule(scheduleId, pricing, { id: admin.id }), publishSchedule(scheduleId, pricing, { id: admin.id })]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await db.seatInventory.count({ where: { scheduleId } })).toBe(60);
    expect((await db.eventSchedule.findUniqueOrThrow({ where: { id: scheduleId } })).totalSeats).toBe(60);
  });

  it("hides drafts from the public", async () => {
    const { scheduleId } = await draftSchedule();
    expect((await app.inject({ method: "GET", url: `/api/v1/schedules/${scheduleId}` })).statusCode).toBe(404);
  });

  it("lists on-sale shows with stable keyset pagination and filters", async () => {
    await seedSchedule({ startsInDays: 3 });
    await seedSchedule({ startsInDays: 5 });
    await seedSchedule({ startsInDays: 7 });

    const page1 = (await app.inject({ method: "GET", url: "/api/v1/events?limit=2" })).json();
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).toBeTruthy();
    const page2 = (await app.inject({ method: "GET", url: `/api/v1/events?limit=2&cursor=${page1.nextCursor}` })).json();
    expect(page2.items).toHaveLength(1);
    expect(page2.nextCursor).toBeNull();
    const starts = [...page1.items, ...page2.items].map((i: { startsAt: string }) => i.startsAt);
    expect([...starts].sort()).toEqual(starts);
    expect(new Set([...page1.items, ...page2.items].map((i: { scheduleId: string }) => i.scheduleId)).size).toBe(3);

    const none = (await app.inject({ method: "GET", url: "/api/v1/events?city=Atlantis" })).json();
    expect(none.items).toHaveLength(0);
    const gwalior = (await app.inject({ method: "GET", url: "/api/v1/events?city=gwalior&category=music" })).json();
    expect(gwalior.items).toHaveLength(3);
  });

  it("filters by day in Indian time", async () => {
    const { scheduleId } = await seedSchedule({ startsInDays: 5 });
    // 00:30 in India on 15 January is still 14 January in UTC.
    await db.eventSchedule.update({ where: { id: scheduleId }, data: { startsAt: new Date("2099-01-15T00:30:00+05:30"), endsAt: new Date("2099-01-15T03:30:00+05:30") } });
    const found = async (query: string) => (await app.inject({ method: "GET", url: `/api/v1/events?${query}` })).json().items.length;
    expect(await found("from=2099-01-15")).toBe(1);
    expect(await found("from=2099-01-16")).toBe(0);
    expect(await found("to=2099-01-14")).toBe(0);
    expect(await found("to=2099-01-15")).toBe(1);
  });

  it("answers ids and cursors beyond BIGINT with a client error or an ordinary page, never a 500", async () => {
    const big = "9999999999999999999";
    const headers = await bearer(await createUser());
    const status = async (url: string) => (await app.inject({ method: "GET", url: `/api/v1${url}`, headers })).statusCode;
    for (const url of [`/schedules/${big}`, `/schedules/${big}/seatmap`, `/bookings/${big}`, `/holds/${big}`, "/holds/abc"]) expect(await status(url)).toBe(400);
    for (const cursor of [`${big}9.1`, `1.${big}`]) expect(await status(`/events?cursor=${Buffer.from(cursor).toString("base64url")}`)).toBe(200);
  });

  it("serves the layout and a packed status string, marking the caller's own hold", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 2, seatsPerRow: 10 });
    const user = await createUser();
    const hold = await acquireHold({ scheduleId, seatIds: [seatIds[3]!, seatIds[4]!], userId: user.id });

    const res = await app.inject({ method: "GET", url: `/api/v1/schedules/${scheduleId}/seatmap`, headers: await bearer(user) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.layout.seats).toHaveLength(20);
    expect(body.status).toHaveLength(20);
    expect(body.status[3]).toBe("H");
    expect(body.status[4]).toBe("H");
    expect(body.status.replaceAll("H", "")).toBe("A".repeat(18));
    expect(body.myHold.holdId).toBe(hold.holdId.toString());
    expect(body.layout.seats[3].seatId).toBe(seatIds[3]!.toString());

    const anonymous = (await app.inject({ method: "GET", url: `/api/v1/schedules/${scheduleId}/seatmap` })).json();
    expect(anonymous.myHold).toBeNull();
  });

  it("reports an expired hold as available before the sweeper has run", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    const user = await createUser();
    const hold = await acquireHold({ scheduleId, seatIds: [seatIds[0]!], userId: user.id });
    await db.$executeRaw`UPDATE seat_inventory SET held_until = now() - interval '1 second' WHERE hold_id = ${hold.holdId}`;

    const res = await app.inject({ method: "GET", url: `/api/v1/schedules/${scheduleId}/seatmap/status` });
    expect(res.json().status).toBe("AAAAA");
  });
});
