import type { SeatUpdate } from "@ticketforge/shared";
import { config } from "../config.js";
import { eventBus } from "../infra/bus.js";
import { db } from "../infra/db.js";
import { logger } from "../infra/logger.js";
import { signEmailToken } from "../modules/auth/tokens.js";
import { confirmationMail, refundMail, sendMail, verificationMail } from "../modules/notification/mailer.js";
import { executeRefund } from "../modules/payment/refund.service.js";

/**
 * Outbox consumers. Delivery is at-least-once (publish, then crash before marking processed, and the
 * event is delivered again), so every handler must be idempotent: re-publishing a seat state is
 * harmless, the refund is keyed, and a duplicate email is the accepted worst case.
 */
export async function handleOutboxEvent(eventType: string, payload: Record<string, unknown>): Promise<void> {
  switch (eventType) {
    case "seats.changed": {
      const { scheduleId, updates } = payload as { scheduleId: string; updates: SeatUpdate[] };
      await eventBus().publish({ kind: "seats", scheduleId, updates });
      return;
    }
    case "schedule.published": {
      await eventBus().publish({ kind: "schedule-changed", scheduleId: String(payload.scheduleId) });
      return;
    }
    case "user.registered": {
      const user = await db.user.findUnique({ where: { id: BigInt(String(payload.userId)) }, select: { id: true, email: true, fullName: true, emailVerifiedAt: true } });
      if (!user || user.emailVerifiedAt) return;
      const link = `${config.clientOrigin}/verify-email?token=${encodeURIComponent(signEmailToken(user.id))}`;
      await sendMail(verificationMail({ to: user.email, name: user.fullName, link }));
      return;
    }
    case "booking.confirmed": {
      const booking = await db.booking.findUnique({
        where: { id: BigInt(String(payload.bookingId)) },
        select: {
          id: true,
          reference: true,
          totalMinor: true,
          user: { select: { email: true, fullName: true } },
          items: { select: { seatLabel: true }, orderBy: { id: "asc" } },
          schedule: { select: { startsAt: true, event: { select: { title: true } }, venue: { select: { name: true, city: true } } } },
        },
      });
      if (!booking) return;
      await sendMail(
        confirmationMail({
          to: booking.user.email,
          name: booking.user.fullName,
          reference: booking.reference,
          eventTitle: booking.schedule.event.title,
          startsAt: booking.schedule.startsAt,
          venue: `${booking.schedule.venue.name}, ${booking.schedule.venue.city}`,
          seats: booking.items.map((i) => i.seatLabel),
          totalMinor: booking.totalMinor,
          link: `${config.clientOrigin}/bookings/${booking.id}`,
        }),
      );
      return;
    }
    case "refund.requested": {
      const refundId = BigInt(String(payload.refundId));
      const outcome = await executeRefund(refundId);
      if (outcome === "processed") {
        const refund = await db.refund.findUnique({ where: { id: refundId }, select: { amountMinor: true, booking: { select: { reference: true, user: { select: { email: true, fullName: true } } } } } });
        if (refund) {
          await sendMail(refundMail({ to: refund.booking.user.email, name: refund.booking.user.fullName, reference: refund.booking.reference, amountMinor: refund.amountMinor })).catch((err: Error) =>
            logger.warn({ err: err.message }, "Refund email failed (refund itself succeeded)"),
          );
        }
      }
      return;
    }
    default:
      // Unknown types are acknowledged: retrying something no handler understands only fills the logs.
      logger.warn({ eventType }, "No handler for outbox event type; acknowledging");
  }
}
