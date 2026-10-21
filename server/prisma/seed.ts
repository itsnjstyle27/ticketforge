/**
 * Demo data, created through the real services (venue layout generation, set-based publishing, the
 * hold -> checkout -> mock payment -> confirm flow), so seeding itself exercises the booking path.
 *
 *   pnpm db:seed        (reseed from scratch with pnpm db:reset)
 */
import type { CreateVenueInput } from "@ticketforge/shared";
import { config } from "../src/config.js";
import { db } from "../src/infra/db.js";
import { kv } from "../src/infra/kv.js";
import { hashPassword } from "../src/modules/auth/password.js";
import { createCheckout } from "../src/modules/booking/booking.service.js";
import { cancelBooking } from "../src/modules/booking/cancel.service.js";
import { confirmBooking } from "../src/modules/booking/confirm.service.js";
import { createEvent, createSchedule, getScheduleSetup, publishSchedule } from "../src/modules/catalog/schedule.service.js";
import { createVenue } from "../src/modules/catalog/venue.service.js";
import { acquireHold } from "../src/modules/inventory/hold.service.js";
import { gatewayFor } from "../src/modules/payment/gateway.js";
import type { MockGateway } from "../src/modules/payment/mock.gateway.js";
import { blockSeats } from "../src/modules/admin/admin.service.js";

const DAY = 86_400_000;
const at = (days: number, hour: number, minute = 0) => {
  const d = new Date(Date.now() + days * DAY);
  d.setUTCHours(hour - 5, minute - 30, 0, 0); // hour given in IST
  return d;
};

const venues: Array<CreateVenueInput & { key: string }> = [
  {
    key: "rangmanch",
    name: "Rangmanch Auditorium",
    city: "Gwalior",
    address: "Jayendraganj, Lashkar, Gwalior 474009",
    sections: [
      { name: "Stalls", rows: 14, seatsPerRow: 24, accessibleRows: [14] },
      { name: "Dress Circle", rows: 8, seatsPerRow: 22, accessibleRows: [] },
      { name: "Balcony", rows: 6, seatsPerRow: 20, accessibleRows: [] },
    ],
  },
  {
    key: "lakeside",
    name: "Lakeside Arena",
    city: "Bengaluru",
    address: "Outer Ring Road, Bellandur, Bengaluru 560103",
    sections: [
      { name: "Floor A", rows: 14, seatsPerRow: 30, accessibleRows: [1] },
      { name: "Floor B", rows: 14, seatsPerRow: 30, accessibleRows: [] },
      { name: "Upper Tier", rows: 10, seatsPerRow: 34, accessibleRows: [] },
    ],
  },
  {
    key: "harbour",
    name: "Harbour Hall",
    city: "Mumbai",
    address: "Ballard Estate, Fort, Mumbai 400001",
    sections: [
      { name: "Orchestra", rows: 12, seatsPerRow: 20, accessibleRows: [12] },
      { name: "Mezzanine", rows: 6, seatsPerRow: 18, accessibleRows: [] },
    ],
  },
  {
    key: "courtyard",
    name: "The Courtyard Club",
    city: "Pune",
    address: "Koregaon Park Lane 6, Pune 411001",
    sections: [{ name: "Main Floor", rows: 8, seatsPerRow: 16, accessibleRows: [8] }],
  },
  {
    key: "metro",
    name: "Metro Convention Centre",
    city: "New Delhi",
    address: "Pragati Vihar, New Delhi 110003",
    sections: [{ name: "Plenary Hall", rows: 18, seatsPerRow: 28, accessibleRows: [1, 18] }],
  },
];

type TicketTier = { name: string; priceMinor: number; colorHex: string };
const tiers = {
  concert: [
    { name: "Platinum", priceMinor: 450_000, colorHex: "#7c3aed" },
    { name: "Gold", priceMinor: 250_000, colorHex: "#d97706" },
    { name: "Silver", priceMinor: 120_000, colorHex: "#0891b2" },
  ],
  classical: [
    { name: "Premium", priceMinor: 150_000, colorHex: "#be123c" },
    { name: "Standard", priceMinor: 80_000, colorHex: "#2563eb" },
    { name: "Gallery", priceMinor: 40_000, colorHex: "#059669" },
  ],
  theatre: [
    { name: "Orchestra", priceMinor: 180_000, colorHex: "#9333ea" },
    { name: "Mezzanine", priceMinor: 95_000, colorHex: "#0d9488" },
  ],
  club: [{ name: "General", priceMinor: 69_900, colorHex: "#e11d48" }],
  summit: [{ name: "Delegate", priceMinor: 349_900, colorHex: "#4f46e5" }],
} satisfies Record<string, TicketTier[]>;

const events: Array<{
  title: string;
  category: "music" | "comedy" | "theatre" | "sports" | "tech" | "family";
  description: string;
  venue: string;
  tiers: TicketTier[];
  schedules: Array<{ startsAt: Date; durationHours: number; salesOpenAt?: Date }>;
}> = [
  {
    title: "Neon Skyline: The Arena Tour",
    category: "music",
    description:
      "The synth-pop collective brings its biggest production yet to Bengaluru: three hours of new material, the old anthems and a light rig built for arenas.\n\nDoors open 90 minutes before the show. No re-entry.",
    venue: "lakeside",
    tiers: tiers.concert,
    schedules: [
      { startsAt: at(18, 19, 30), durationHours: 3 },
      // Sales open in a few minutes: watch the countdown, then the rush.
      { startsAt: at(19, 19, 30), durationHours: 3, salesOpenAt: new Date(Date.now() + 10 * 60_000) },
    ],
  },
  {
    title: "Raag Sandhya: An Evening of Hindustani Classical",
    category: "music",
    description:
      "A sitar and sarod jugalbandi in the city of music, followed by a khayal recital in the Gwalior gharana tradition. Accompanied on tabla.\n\nThe performance runs without an interval; latecomers are seated at the first pause.",
    venue: "rangmanch",
    tiers: tiers.classical,
    schedules: [
      { startsAt: at(9, 18, 30), durationHours: 3 },
      { startsAt: at(40, 18, 30), durationHours: 3 },
    ],
  },
  {
    title: "Late Night Stand-Up",
    category: "comedy",
    description: "Four comics, one mic, no filter. A rotating line-up of the city's sharpest new voices and a headliner we can't name yet.\n\nAges 18+. Two-drink minimum at the bar.",
    venue: "courtyard",
    tiers: tiers.club,
    schedules: [
      { startsAt: at(1, 21), durationHours: 2 },
      { startsAt: at(8, 21), durationHours: 2 },
      { startsAt: at(15, 21), durationHours: 2 },
    ],
  },
  {
    title: "Kaagaz Ki Kashti",
    category: "theatre",
    description: "A Hindi drama about three generations of a Bombay family and the house they cannot agree to sell. Two acts with one interval.\n\nPerformed in Hindi with English surtitles.",
    venue: "harbour",
    tiers: tiers.theatre,
    schedules: [
      { startsAt: at(5, 19), durationHours: 2.5 },
      { startsAt: at(12, 19), durationHours: 2.5 },
    ],
  },
  {
    title: "Distributed Systems Summit 2026",
    category: "tech",
    description:
      "A one-day conference on building systems that stay correct under load: consensus, queues, idempotency, observability and the incidents that taught us. Twelve talks, two panels, one very long coffee break.",
    venue: "metro",
    tiers: tiers.summit,
    schedules: [{ startsAt: at(27, 9, 30), durationHours: 9 }],
  },
  {
    title: "Little Explorers Science Show",
    category: "family",
    description: "Liquid nitrogen, giant bubbles and a very loud Tesla coil. An interactive science show for curious kids aged 6 to 12 and the adults they bring along.",
    venue: "rangmanch",
    tiers: tiers.classical,
    schedules: [{ startsAt: at(23, 11), durationHours: 1.5 }],
  },
  {
    title: "City Derby: Big Screen Watch Party",
    category: "sports",
    description: "The season's biggest derby on a 20-metre screen, with stadium sound, live commentary from former players and a halftime quiz.",
    venue: "lakeside",
    tiers: tiers.concert.map((t) => ({ ...t, priceMinor: Math.round(t.priceMinor / 5) })),
    schedules: [{ startsAt: at(33, 20), durationHours: 3 }],
  },
];

async function main() {
  if ((await db.venue.count()) > 0) {
    console.log("Database already seeded. Run `pnpm db:reset` to start over.");
    return;
  }
  const adminPassword = process.env.SEED_ADMIN_PASSWORD;
  const userPassword = process.env.SEED_USER_PASSWORD;
  if (!adminPassword || adminPassword.length < 12 || !userPassword || userPassword.length < 12) {
    throw new Error("Set SEED_ADMIN_PASSWORD and SEED_USER_PASSWORD (12+ characters) in .env; `pnpm setup:env` generates them.");
  }

  console.log("Creating users...");
  const verified = new Date();
  const admin = await db.user.create({
    data: { email: "admin@ticketforge.local", fullName: "Riya Kapoor (Admin)", role: "ADMIN", passwordHash: await hashPassword(adminPassword), emailVerifiedAt: verified },
  });
  const userHash = await hashPassword(userPassword);
  await db.user.create({ data: { email: "asha@ticketforge.local", fullName: "Asha Verma", passwordHash: userHash, emailVerifiedAt: verified } });
  const firstNames = ["Arjun", "Meera", "Kabir", "Ishita", "Rohan", "Sana", "Vikram", "Ananya", "Dev", "Priya", "Aarav", "Nisha", "Karan", "Tara", "Imran", "Zoya"];
  const lastNames = ["Sharma", "Iyer", "Khan", "Reddy", "Patel", "Das", "Nair", "Gupta", "Singh", "Mehta"];
  await db.user.createMany({
    data: Array.from({ length: 48 }, (_, i) => ({
      email: `fan${i + 1}@ticketforge.local`,
      fullName: `${firstNames[i % firstNames.length]} ${lastNames[(i * 7) % lastNames.length]}`,
      passwordHash: userHash,
      emailVerifiedAt: verified,
    })),
  });
  const fans = await db.user.findMany({ where: { email: { startsWith: "fan" } }, orderBy: { id: "asc" }, select: { id: true } });
  const actor = { id: admin.id };

  console.log("Creating venues...");
  const venueIds = new Map<string, string>();
  for (const { key, ...venue } of venues) {
    const created = await createVenue(venue, actor);
    venueIds.set(key, created.id);
    console.log(`  ${venue.name} (${created.capacity} seats)`);
  }

  console.log("Creating events and publishing schedules...");
  const published: Array<{ scheduleId: bigint; title: string; startsAt: Date; salesOpenAt: Date }> = [];
  for (const event of events) {
    const { id: eventId } = await createEvent({ title: event.title, description: event.description, category: event.category }, actor);
    for (const s of event.schedules) {
      const salesOpenAt = s.salesOpenAt ?? new Date(Date.now() - 2 * DAY);
      const { scheduleId } = await createSchedule(
        {
          eventId,
          venueId: venueIds.get(event.venue)!,
          startsAt: s.startsAt.toISOString(),
          endsAt: new Date(s.startsAt.getTime() + s.durationHours * 3_600_000).toISOString(),
          salesOpenAt: salesOpenAt.toISOString(),
          ticketTypes: event.tiers,
        },
        actor,
      );
      // Front sections get the top tier, and so on down; extra sections reuse the cheapest tier.
      const setup = await getScheduleSetup(BigInt(scheduleId));
      const sectionPricing = setup.sections.map((section, i) => ({ sectionId: section.id, ticketTypeId: setup.ticketTypes[Math.min(i, setup.ticketTypes.length - 1)]!.id }));
      const { totalSeats } = await publishSchedule(BigInt(scheduleId), { sectionPricing }, actor);
      published.push({ scheduleId: BigInt(scheduleId), title: event.title, startsAt: s.startsAt, salesOpenAt });
      console.log(`  ${event.title} @ ${s.startsAt.toISOString().slice(0, 16)}: ${totalSeats} seats`);
    }
  }

  if (config.payments.provider !== "mock") {
    console.log("PAYMENT_PROVIDER is not mock: skipping demo bookings.");
    return;
  }

  console.log("Booking seats through the real flow (hold -> checkout -> pay -> confirm)...");
  const gateway = (await gatewayFor("MOCK")) as MockGateway;
  // Shows already on sale and more than a day out (inside 24 hours cancellation is closed).
  const bookable = published.filter((p) => p.salesOpenAt.getTime() <= Date.now() && p.startsAt.getTime() - Date.now() > DAY);
  let booked = 0;
  const confirmedBookings: bigint[] = [];
  for (const [i, fan] of fans.entries()) {
    const target = bookable[i % bookable.length]!;
    const free = await db.seatInventory.findMany({ where: { scheduleId: target.scheduleId, status: "AVAILABLE" }, orderBy: { id: "asc" }, select: { seatId: true } });
    if (free.length < 4) continue;
    const count = 1 + (i % 4);
    const start = (i * 37) % (free.length - count);
    const seatIds = free.slice(start, start + count).map((s) => s.seatId);
    try {
      const hold = await acquireHold({ scheduleId: target.scheduleId, seatIds, userId: fan.id });
      const checkout = await createCheckout({ holdId: hold.holdId, userId: fan.id });
      const { payment } = await gateway.simulatePayment(checkout.gatewayOrderId, "success");
      const result = await confirmBooking({ gatewayOrderId: checkout.gatewayOrderId, gatewayPaymentId: payment.id, source: "client" });
      confirmedBookings.push(result.bookingId);
      booked++;
    } catch (err) {
      console.warn(`  skipped a demo booking: ${(err as Error).message}`);
    }
  }
  console.log(`  ${booked} confirmed bookings`);

  // One cancellation (refund flows through the outbox to the worker) and a few house seats.
  if (confirmedBookings[0]) {
    const owner = await db.booking.findUniqueOrThrow({ where: { id: confirmedBookings[0] }, select: { userId: true } });
    await cancelBooking({ bookingId: confirmedBookings[0], actorId: owner.userId }).catch((err: Error) => console.warn(`  cancellation skipped: ${err.message}`));
  }
  const firstSchedule = published[0]!;
  const house = await db.seatInventory.findMany({ where: { scheduleId: firstSchedule.scheduleId, status: "AVAILABLE" }, take: 6, orderBy: { id: "asc" }, select: { seatId: true } });
  await blockSeats(firstSchedule.scheduleId, { seatIds: house.map((h) => h.seatId.toString()), reason: "House seats for the artist's guests" }, actor);

  // Historical events from seeding are not news: mark them delivered so the worker does not replay
  // 50 confirmation emails on its first start. Refund requests stay pending for the worker.
  await db.outboxEvent.updateMany({ where: { processedAt: null, eventType: { not: "refund.requested" } }, data: { processedAt: new Date() } });

  console.log("\nSeeded. Sign in as admin@ticketforge.local or asha@ticketforge.local (passwords are in .env).");
}

main()
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$disconnect();
    await kv().close();
  });
