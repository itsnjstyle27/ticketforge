import { createHash } from "node:crypto";
import { type EventListItem, type ListEventsQuery, type Page, type ScheduleDetail, availabilityBucket, idSchema } from "@ticketforge/shared";
import { NotFoundError } from "../../errors.js";
import { type Prisma, db } from "../../infra/db.js";
import { kv } from "../../infra/kv.js";

const LIST_TTL = 30;

/** Keyset cursor over (starts_at, id): O(log n) at any depth and stable while rows are inserted. */
function encodeCursor(startsAt: Date, id: bigint) {
  return Buffer.from(`${startsAt.getTime()}.${id}`).toString("base64url");
}

function decodeCursor(cursor: string): { startsAt: Date; id: bigint } | null {
  const [ms, id] = Buffer.from(cursor, "base64url").toString("utf8").split(".");
  if (!ms || !/^\d{1,15}$/.test(ms) || !idSchema.safeParse(id).success) return null;
  return { startsAt: new Date(Number(ms)), id: BigInt(id!) };
}

/**
 * Event discovery. Pure read, cached briefly; the cache key covers every parameter that affects the
 * result, or two different queries would collide on one entry. (At scale this reads from a replica so
 * a stampede of browsers cannot starve the primary of the transactions that matter.)
 */
export async function listEvents(query: ListEventsQuery): Promise<Page<EventListItem>> {
  const cacheKey = `events:list:${createHash("sha1").update(JSON.stringify(query)).digest("hex").slice(0, 20)}`;
  const cached = await kv().get(cacheKey).catch(() => null);
  if (cached) return JSON.parse(cached) as Page<EventListItem>;

  const now = new Date();
  // Dates are days in India, like every time the site shows.
  const from = query.from ? new Date(`${query.from}T00:00:00+05:30`) : now;
  const cursor = query.cursor ? decodeCursor(query.cursor) : null;
  const where: Prisma.EventScheduleWhereInput = {
    status: "ON_SALE",
    startsAt: { gte: from > now ? from : now, ...(query.to ? { lte: new Date(`${query.to}T23:59:59+05:30`) } : {}) },
    ...(query.city ? { venue: { city: { equals: query.city, mode: "insensitive" } } } : {}),
    event: {
      ...(query.category ? { category: query.category } : {}),
      ...(query.q ? { title: { contains: query.q, mode: "insensitive" } } : {}),
    },
    ...(cursor ? { OR: [{ startsAt: { gt: cursor.startsAt } }, { startsAt: cursor.startsAt, id: { gt: cursor.id } }] } : {}),
  };

  const rows = await db.eventSchedule.findMany({
    where,
    orderBy: [{ startsAt: "asc" }, { id: "asc" }],
    take: query.limit + 1, // one extra row answers "is there a next page?" without a COUNT(*)
    select: {
      id: true,
      startsAt: true,
      salesOpenAt: true,
      totalSeats: true,
      soldSeats: true,
      event: { select: { title: true, slug: true, category: true, bannerUrl: true } },
      venue: { select: { name: true, city: true } },
      ticketTypes: { select: { priceMinor: true, currency: true }, orderBy: { priceMinor: "asc" }, take: 1 },
    },
  });

  const hasMore = rows.length > query.limit;
  const page = hasMore ? rows.slice(0, query.limit) : rows;
  const last = page[page.length - 1];
  const result: Page<EventListItem> = {
    items: page.map((s) => ({
      scheduleId: s.id.toString(),
      title: s.event.title,
      slug: s.event.slug,
      category: s.event.category,
      bannerUrl: s.event.bannerUrl,
      venue: s.venue.name,
      city: s.venue.city,
      startsAt: s.startsAt.toISOString(),
      salesOpenAt: s.salesOpenAt.toISOString(),
      fromPriceMinor: s.ticketTypes[0]?.priceMinor ?? 0,
      currency: s.ticketTypes[0]?.currency ?? "INR",
      // Coarse buckets only: exact remaining counts on a list endpoint are a free scraping feed.
      availability: availabilityBucket(s.soldSeats, s.totalSeats),
    })),
    nextCursor: hasMore && last ? encodeCursor(last.startsAt, last.id) : null,
  };
  await kv().set(cacheKey, JSON.stringify(result), LIST_TTL).catch(() => undefined);
  return result;
}

export async function listCities(): Promise<string[]> {
  const cached = await kv().get("events:cities").catch(() => null);
  if (cached) return JSON.parse(cached) as string[];
  const rows = await db.venue.findMany({
    where: { schedules: { some: { status: "ON_SALE", startsAt: { gte: new Date() } } } },
    distinct: ["city"],
    select: { city: true },
    orderBy: { city: "asc" },
  });
  const cities = rows.map((r) => r.city);
  await kv().set("events:cities", JSON.stringify(cities), 300).catch(() => undefined);
  return cities;
}

export async function getScheduleDetail(scheduleId: bigint, options: { includeDraft?: boolean } = {}): Promise<ScheduleDetail> {
  const s = await db.eventSchedule.findUnique({
    where: { id: scheduleId },
    include: {
      event: true,
      venue: true,
      ticketTypes: { orderBy: { priceMinor: "desc" } },
    },
  });
  if (!s || (s.status === "DRAFT" && !options.includeDraft)) throw new NotFoundError("Event");
  const others = await db.eventSchedule.findMany({
    where: { eventId: s.eventId, status: "ON_SALE", startsAt: { gte: new Date() }, id: { not: s.id } },
    orderBy: { startsAt: "asc" },
    take: 6,
    select: { id: true, startsAt: true, venue: { select: { name: true, city: true } } },
  });
  return {
    scheduleId: s.id.toString(),
    status: s.status,
    startsAt: s.startsAt.toISOString(),
    endsAt: s.endsAt.toISOString(),
    salesOpenAt: s.salesOpenAt.toISOString(),
    availability: availabilityBucket(s.soldSeats, s.totalSeats),
    event: {
      id: s.event.id.toString(),
      title: s.event.title,
      slug: s.event.slug,
      description: s.event.description,
      category: s.event.category,
      bannerUrl: s.event.bannerUrl,
    },
    venue: { id: s.venue.id.toString(), name: s.venue.name, city: s.venue.city, address: s.venue.address },
    ticketTypes: s.ticketTypes.map((t) => ({ id: t.id.toString(), name: t.name, priceMinor: t.priceMinor, currency: t.currency, colorHex: t.colorHex })),
    otherSchedules: others.map((o) => ({ scheduleId: o.id.toString(), startsAt: o.startsAt.toISOString(), venue: o.venue.name, city: o.venue.city })),
    serverTime: new Date().toISOString(),
  };
}
