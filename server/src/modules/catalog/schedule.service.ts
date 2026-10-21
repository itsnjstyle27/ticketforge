import { randomBytes } from "node:crypto";
import type { CreateEventInput, CreateScheduleInput, PublishScheduleInput } from "@ticketforge/shared";
import { BadRequestError, ConflictError, NotFoundError } from "../../errors.js";
import { db, isUniqueViolation, transaction } from "../../infra/db.js";
import { logger } from "../../infra/logger.js";
import { enqueue } from "../../infra/outbox.js";
import { audit } from "../admin/audit.js";

type Actor = { id: bigint; ip?: string };

export function slugify(title: string): string {
  return title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 200);
}

export async function createEvent(input: CreateEventInput, actor: Actor) {
  const base = slugify(input.title) || "event";
  // Try the clean slug first; on collision append a short random suffix. The unique constraint
  // decides, never a check-then-insert.
  for (const slug of [base, `${base}-${randomBytes(3).toString("hex")}`, `${base}-${randomBytes(4).toString("hex")}`]) {
    try {
      return await transaction(async (tx) => {
        const event = await tx.event.create({ data: { ...input, slug, bannerUrl: input.bannerUrl ?? null } });
        await audit(tx, { actorId: actor.id, action: "EVENT_CREATE", entityType: "event", entityId: event.id.toString(), after: { title: event.title, slug }, ipAddress: actor.ip });
        return { id: event.id.toString(), slug };
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
    }
  }
  throw new ConflictError("Could not allocate a unique slug for this event; try a different title");
}

export async function createSchedule(input: CreateScheduleInput, actor: Actor) {
  const [event, venue] = await Promise.all([
    db.event.findUnique({ where: { id: BigInt(input.eventId) }, select: { id: true } }),
    db.venue.findUnique({ where: { id: BigInt(input.venueId) }, select: { id: true } }),
  ]);
  if (!event) throw new NotFoundError("Event");
  if (!venue) throw new NotFoundError("Venue");
  const names = new Set(input.ticketTypes.map((t) => t.name.toLowerCase()));
  if (names.size !== input.ticketTypes.length) throw new BadRequestError("Ticket type names must be unique");

  return transaction(async (tx) => {
    const schedule = await tx.eventSchedule.create({
      data: {
        eventId: event.id,
        venueId: venue.id,
        startsAt: new Date(input.startsAt),
        endsAt: new Date(input.endsAt),
        salesOpenAt: new Date(input.salesOpenAt),
        status: "DRAFT",
        ticketTypes: { create: input.ticketTypes.map((t) => ({ name: t.name, priceMinor: t.priceMinor, colorHex: t.colorHex })) },
      },
      include: { ticketTypes: true },
    });
    await audit(tx, {
      actorId: actor.id,
      action: "SCHEDULE_CREATE",
      entityType: "event_schedule",
      entityId: schedule.id.toString(),
      after: { startsAt: input.startsAt, salesOpenAt: input.salesOpenAt, ticketTypes: input.ticketTypes },
      ipAddress: actor.ip,
    });
    return { scheduleId: schedule.id.toString() };
  });
}

/** What the publish screen needs: the venue's sections and the schedule's ticket types. */
export async function getScheduleSetup(scheduleId: bigint) {
  const s = await db.eventSchedule.findUnique({
    where: { id: scheduleId },
    include: {
      event: { select: { title: true } },
      ticketTypes: { orderBy: { priceMinor: "desc" } },
      venue: { include: { sections: { orderBy: { displayOrder: "asc" }, include: { _count: { select: { seats: true } } } } } },
    },
  });
  if (!s) throw new NotFoundError("Schedule");
  return {
    scheduleId: s.id.toString(),
    status: s.status,
    title: s.event.title,
    venue: s.venue.name,
    startsAt: s.startsAt.toISOString(),
    ticketTypes: s.ticketTypes.map((t) => ({ id: t.id.toString(), name: t.name, priceMinor: t.priceMinor, colorHex: t.colorHex })),
    sections: s.venue.sections.map((sec) => ({ id: sec.id.toString(), name: sec.name, seatCount: sec._count.seats })),
  };
}

/**
 * Publish: materialise one inventory row per seat and open sales.
 *
 * Set-based INSERT ... SELECT per section: one statement instead of 4,000 round trips with a
 * transaction open the whole time. ON CONFLICT DO NOTHING against UNIQUE (schedule_id, seat_id)
 * makes it idempotent, and the schedule row is locked FOR UPDATE so two admins publishing at once
 * serialise: the second sees ON_SALE and stops, instead of both reading DRAFT and the second
 * overwriting total_seats with the 0 rows it managed to insert.
 */
export async function publishSchedule(scheduleId: bigint, input: PublishScheduleInput, actor: Actor) {
  return transaction(
    async (tx) => {
      const [locked] = await tx.$queryRaw<Array<{ id: bigint; status: string; venue_id: bigint }>>`
        SELECT id, status::text AS status, venue_id FROM event_schedule WHERE id = ${scheduleId} FOR UPDATE`;
      if (!locked) throw new NotFoundError("Schedule");
      if (locked.status !== "DRAFT") throw new ConflictError("This schedule has already been published", undefined, "ALREADY_PUBLISHED");

      const [sections, ticketTypes] = await Promise.all([
        tx.section.findMany({ where: { venueId: locked.venue_id }, select: { id: true }, orderBy: { displayOrder: "asc" } }),
        tx.ticketType.findMany({ where: { scheduleId }, select: { id: true, priceMinor: true } }),
      ]);
      const pricing = new Map(input.sectionPricing.map((p) => [p.sectionId, p.ticketTypeId]));
      const sectionIds = new Set(sections.map((s) => s.id.toString()));
      for (const sectionId of pricing.keys()) {
        if (!sectionIds.has(sectionId)) throw new BadRequestError(`Section ${sectionId} is not in this venue`);
      }
      const typeById = new Map(ticketTypes.map((t) => [t.id.toString(), t]));

      let total = 0;
      // Section by section in display order, seats front-to-back and left-to-right: inventory ids
      // (and therefore layout positions) follow the physical layout.
      for (const section of sections) {
        const ticketTypeId = pricing.get(section.id.toString());
        // Every section must be priced: a missing one would render as gaps in the map nobody can buy.
        if (!ticketTypeId) throw new BadRequestError(`Section ${section.id} has no ticket type assigned`);
        const ticketType = typeById.get(ticketTypeId);
        if (!ticketType) throw new BadRequestError(`Ticket type ${ticketTypeId} is not part of this schedule`);
        total += await tx.$executeRaw`
          INSERT INTO seat_inventory (schedule_id, seat_id, ticket_type_id, status, price_minor, version, updated_at)
          SELECT ${scheduleId}, s.id, ${ticketType.id}, 'AVAILABLE', ${ticketType.priceMinor}, 0, now()
            FROM seat s
           WHERE s.section_id = ${section.id}
           ORDER BY s.pos_y, s.pos_x
          ON CONFLICT (schedule_id, seat_id) DO NOTHING`;
      }

      await tx.eventSchedule.update({ where: { id: scheduleId }, data: { status: "ON_SALE", totalSeats: total, publishedAt: new Date() } });
      await enqueue(tx, {
        eventType: "schedule.published",
        aggregate: "schedule",
        aggregateId: scheduleId.toString(),
        payload: { scheduleId: scheduleId.toString(), totalSeats: total },
      });
      await audit(tx, {
        actorId: actor.id,
        action: "SCHEDULE_PUBLISH",
        entityType: "event_schedule",
        entityId: scheduleId.toString(),
        before: { status: "DRAFT" },
        after: { status: "ON_SALE", totalSeats: total, sectionPricing: input.sectionPricing },
        ipAddress: actor.ip,
      });
      logger.info({ scheduleId: scheduleId.toString(), total }, "Schedule published");
      return { scheduleId: scheduleId.toString(), totalSeats: total };
    },
    { timeoutMs: 30_000 }, // a large venue needs headroom beyond the default
  );
}
