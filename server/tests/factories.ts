import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { db } from "../src/infra/db.js";
import { hashPassword } from "../src/modules/auth/password.js";
import { signAccessToken } from "../src/modules/auth/tokens.js";
import { createCheckout } from "../src/modules/booking/booking.service.js";
import { createEvent, createSchedule, getScheduleSetup, publishSchedule } from "../src/modules/catalog/schedule.service.js";
import { createVenue } from "../src/modules/catalog/venue.service.js";
import { acquireHold } from "../src/modules/inventory/hold.service.js";
import { gatewayFor } from "../src/modules/payment/gateway.js";
import type { MockGateway } from "../src/modules/payment/mock.gateway.js";

export const PASSWORD = "correct-horse-battery-staple";
let counter = 0;
let cachedHash: string | undefined;

/** Argon2 is deliberately slow (~50-100 ms); hash once and reuse, or a 200-user crowd costs 20 s. */
async function passwordHash() {
  cachedHash ??= await hashPassword(PASSWORD);
  return cachedHash;
}

export async function createUser(overrides: { email?: string; role?: "USER" | "ADMIN"; verified?: boolean; fullName?: string } = {}) {
  const n = ++counter;
  return db.user.create({
    data: {
      email: overrides.email ?? `user${n}-${randomUUID().slice(0, 6)}@test.local`,
      fullName: overrides.fullName ?? `Test User ${n}`,
      role: overrides.role ?? "USER",
      passwordHash: await passwordHash(),
      emailVerifiedAt: overrides.verified === false ? null : new Date(),
    },
  });
}

export async function createUsers(count: number): Promise<bigint[]> {
  const hash = await passwordHash();
  const prefix = `crowd${++counter}-`;
  await db.user.createMany({
    data: Array.from({ length: count }, (_, i) => ({ email: `${prefix}${i}@test.local`, fullName: `Crowd ${i}`, passwordHash: hash, emailVerifiedAt: new Date() })),
  });
  const users = await db.user.findMany({ where: { email: { startsWith: prefix } }, orderBy: { id: "asc" }, select: { id: true } });
  return users.map((u) => u.id);
}

export async function bearer(user: { id: bigint; role: "USER" | "ADMIN"; emailVerifiedAt?: Date | null }) {
  const { token } = await signAccessToken({ id: user.id, role: user.role, emailVerified: Boolean(user.emailVerifiedAt) });
  return { authorization: `Bearer ${token}` };
}

/**
 * A complete, on-sale schedule built through the real services (layout generation and set-based
 * publishing included). Seat ids come back in inventory order, so tests can target "seat N".
 */
export async function seedSchedule(options: { rows?: number; seatsPerRow?: number; priceMinor?: number; startsInDays?: number; salesOpenInMinutes?: number } = {}) {
  const rows = options.rows ?? 5;
  const seatsPerRow = options.seatsPerRow ?? 20;
  const priceMinor = options.priceMinor ?? 50_000;
  const admin = await createUser({ role: "ADMIN" });
  const actor = { id: admin.id };
  const venue = await createVenue({ name: `Venue ${++counter}`, city: "Gwalior", address: "Test address", sections: [{ name: "Main", rows, seatsPerRow, accessibleRows: [] }] }, actor);
  const event = await createEvent({ title: `Event ${counter}`, description: "A test event description.", category: "music" }, actor);
  const startsAt = new Date(Date.now() + (options.startsInDays ?? 30) * 86_400_000);
  const salesOpenAt = new Date(Date.now() + (options.salesOpenInMinutes ?? -60) * 60_000);
  const { scheduleId } = await createSchedule(
    {
      eventId: event.id,
      venueId: venue.id,
      startsAt: startsAt.toISOString(),
      endsAt: new Date(startsAt.getTime() + 3 * 3_600_000).toISOString(),
      salesOpenAt: salesOpenAt.toISOString(),
      ticketTypes: [{ name: "Standard", priceMinor, colorHex: "#3366ff" }],
    },
    actor,
  );
  const setup = await getScheduleSetup(BigInt(scheduleId));
  await publishSchedule(BigInt(scheduleId), { sectionPricing: setup.sections.map((s) => ({ sectionId: s.id, ticketTypeId: setup.ticketTypes[0]!.id })) }, actor);
  const inventory = await db.seatInventory.findMany({ where: { scheduleId: BigInt(scheduleId) }, orderBy: { id: "asc" }, select: { seatId: true } });
  return { scheduleId: BigInt(scheduleId), seatIds: inventory.map((i) => i.seatId), admin, priceMinor };
}

/** Hold -> checkout (mock order) for one user; returns everything a payment test needs. */
export async function holdAndCheckout(input: { scheduleId: bigint; seatIds: bigint[]; userId: bigint }) {
  const hold = await acquireHold(input);
  const checkout = await createCheckout({ holdId: hold.holdId, userId: input.userId });
  return { hold, checkout };
}

export async function mockGateway(): Promise<MockGateway> {
  return (await gatewayFor("MOCK")) as MockGateway;
}

export async function testApp(): Promise<FastifyInstance> {
  const app = await buildApp();
  await app.ready();
  return app;
}

export const idemKey = () => `test-${randomUUID()}`;

/** Run all outbox events now (what the worker does on its 1 s tick). */
export async function drainOutbox() {
  const { dispatchOutbox } = await import("../src/worker/jobs/outbox-dispatcher.js");
  return dispatchOutbox();
}
