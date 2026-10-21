import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { idSchema, listEventsQuerySchema, type SeatMapResponse } from "@ticketforge/shared";
import { optionalAuth } from "../../http/auth.js";
import { findActiveHold } from "../inventory/hold.service.js";
import { getScheduleDetail, listCities, listEvents } from "./catalog.service.js";
import { getLayout, getStatus } from "./seatmap.service.js";

const idParams = z.object({ id: idSchema });

export async function catalogRoutes(app: FastifyInstance) {
  app.get("/events", async (request) => listEvents(listEventsQuerySchema.parse(request.query)));

  app.get("/events/cities", async () => ({ cities: await listCities() }));

  app.get("/schedules/:id", async (request) => {
    const { id } = idParams.parse(request.params);
    return getScheduleDetail(BigInt(id));
  });

  /** Full map, called once on page load. Logged-in users also get their own active hold. */
  app.get("/schedules/:id/seatmap", { preHandler: [optionalAuth] }, async (request): Promise<SeatMapResponse> => {
    const scheduleId = BigInt(idParams.parse(request.params).id);
    const [layout, status, myHold] = await Promise.all([
      getLayout(scheduleId),
      getStatus(scheduleId),
      request.user ? findActiveHold(request.user.id, scheduleId) : Promise.resolve(null),
    ]);
    // serverTime lets the client render hold countdowns against the server clock, not a skewed device.
    return { layout, status, myHold, serverTime: new Date().toISOString() };
  });

  /** Status only: the re-sync snapshot after a socket gap, and the polling fallback. */
  app.get("/schedules/:id/seatmap/status", async (request, reply) => {
    const scheduleId = BigInt(idParams.parse(request.params).id);
    const status = await getStatus(scheduleId);
    reply.header("Cache-Control", "no-store");
    return { status, serverTime: new Date().toISOString() };
  });
}
