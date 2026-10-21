import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { createBookingSchema, idSchema } from "@ticketforge/shared";
import { currentUser, requireAuth, requireVerifiedEmail } from "../../http/auth.js";
import { idempotency } from "../../http/idempotency.js";
import { rateLimit } from "../../http/rate-limit.js";
import { createCheckout, getBooking, listBookings } from "./booking.service.js";
import { cancelBooking } from "./cancel.service.js";

const idParams = z.object({ id: idSchema });

export async function bookingRoutes(app: FastifyInstance) {
  app.post(
    "/bookings",
    { preHandler: [requireAuth, requireVerifiedEmail, rateLimit({ key: "booking", limit: 20, windowSec: 60, by: "user" }), idempotency] },
    async (request, reply) => {
      const { holdId } = createBookingSchema.parse(request.body);
      return reply.status(201).send(await createCheckout({ holdId: BigInt(holdId), userId: currentUser(request).id }));
    },
  );

  app.get("/bookings", { preHandler: [requireAuth] }, async (request) => ({ items: await listBookings(currentUser(request).id) }));

  app.get("/bookings/:id", { preHandler: [requireAuth] }, async (request) => {
    const { id } = idParams.parse(request.params);
    return getBooking(BigInt(id), currentUser(request).id);
  });

  app.post("/bookings/:id/cancel", { preHandler: [requireAuth, idempotency] }, async (request) => {
    const { id } = idParams.parse(request.params);
    return cancelBooking({ bookingId: BigInt(id), actorId: currentUser(request).id });
  });
}
