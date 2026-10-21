import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  adminCancelSchema,
  createEventSchema,
  createScheduleSchema,
  createVenueSchema,
  cursorQuerySchema,
  idSchema,
  publishScheduleSchema,
  scanTicketSchema,
  seatOperationSchema,
} from "@ticketforge/shared";
import { NotFoundError } from "../../errors.js";
import { currentUser, requireAuth, requireRole } from "../../http/auth.js";
import { bookingRepo, toDetail } from "../booking/booking.service.js";
import { cancelBooking } from "../booking/cancel.service.js";
import { getScheduleDetail } from "../catalog/catalog.service.js";
import { createEvent, createSchedule, getScheduleSetup, publishSchedule } from "../catalog/schedule.service.js";
import { createVenue, listVenues } from "../catalog/venue.service.js";
import { releaseHold } from "../inventory/hold.service.js";
import { scanTicket } from "../ticket/scan.service.js";
import { blockSeats, getDashboard, listAuditLog, listSchedules, opsStatus, retryDeadLetter, searchBookings, unblockSeats } from "./admin.service.js";

const idParams = z.object({ id: idSchema });
const actor = (request: FastifyRequest) => ({ id: currentUser(request).id, ip: request.ip });

/** Every route here requires an ADMIN, and every state change writes the audit log in its transaction. */
export async function adminRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAuth);
  app.addHook("preHandler", requireRole("ADMIN"));

  app.get("/schedules", async () => ({ items: await listSchedules() }));

  app.get("/schedules/:id", async (request) => getScheduleDetail(BigInt(idParams.parse(request.params).id), { includeDraft: true }));

  app.get("/schedules/:id/setup", async (request) => getScheduleSetup(BigInt(idParams.parse(request.params).id)));

  app.get("/schedules/:id/dashboard", async (request) => getDashboard(BigInt(idParams.parse(request.params).id)));

  app.post("/schedules", async (request, reply) => reply.status(201).send(await createSchedule(createScheduleSchema.parse(request.body), actor(request))));

  app.post("/schedules/:id/publish", async (request) => {
    const { id } = idParams.parse(request.params);
    return publishSchedule(BigInt(id), publishScheduleSchema.parse(request.body), actor(request));
  });

  app.post("/schedules/:id/seats/block", async (request) => {
    const { id } = idParams.parse(request.params);
    return blockSeats(BigInt(id), seatOperationSchema.parse(request.body), actor(request));
  });

  app.post("/schedules/:id/seats/unblock", async (request) => {
    const { id } = idParams.parse(request.params);
    return unblockSeats(BigInt(id), seatOperationSchema.parse(request.body), actor(request));
  });

  app.post("/holds/:id/release", async (request) => {
    const { id } = idParams.parse(request.params);
    return releaseHold({ holdId: BigInt(id), userId: currentUser(request).id, admin: { ip: request.ip } });
  });

  app.get("/venues", async () => ({ items: await listVenues() }));

  app.post("/venues", async (request, reply) => reply.status(201).send(await createVenue(createVenueSchema.parse(request.body), actor(request))));

  app.post("/events", async (request, reply) => reply.status(201).send(await createEvent(createEventSchema.parse(request.body), actor(request))));

  app.get("/bookings", async (request) => {
    const { q } = z.object({ q: z.string().trim().max(100).optional() }).parse(request.query);
    return { items: await searchBookings(q) };
  });

  app.get("/bookings/:id", async (request) => {
    // The deliberately-named unscoped read: greppable, and only reachable behind requireRole.
    const booking = await bookingRepo.findAsAdmin(BigInt(idParams.parse(request.params).id));
    if (!booking) throw new NotFoundError("Booking");
    return toDetail(booking);
  });

  app.post("/bookings/:id/cancel", async (request) => {
    const { id } = idParams.parse(request.params);
    const { reason } = adminCancelSchema.parse(request.body);
    return cancelBooking({ bookingId: BigInt(id), actorId: currentUser(request).id, admin: { reason, ip: request.ip } });
  });

  app.post("/tickets/scan", async (request) => scanTicket(scanTicketSchema.parse(request.body).payload, { actorId: currentUser(request).id, ip: request.ip }));

  app.get("/audit-log", async (request) => {
    const { cursor, limit } = cursorQuerySchema.parse(request.query);
    return listAuditLog(cursor ? BigInt(cursor) : undefined, limit);
  });

  app.get("/ops", async () => opsStatus());

  app.post("/ops/dead-letters/:id/retry", async (request) => retryDeadLetter(BigInt(idParams.parse(request.params).id), actor(request)));
}
