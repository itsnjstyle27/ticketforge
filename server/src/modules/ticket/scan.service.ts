import type { ScanResult } from "@ticketforge/shared";
import { db, transaction } from "../../infra/db.js";
import { logger } from "../../infra/logger.js";
import { audit } from "../admin/audit.js";
import { verifyQrPayload } from "./qr.js";

/**
 * Validate a scanned ticket and mark it used.
 *
 * SINGLE USE: the UPDATE sets scanned_at only WHERE scanned_at IS NULL (and not voided). Two scans
 * of the same screenshot at two gates at once produce exactly one affected row; the other sees zero
 * and is refused. The same conditional-write pattern as the seat claim, on a different resource.
 *
 * Severity is not decoration: a forged signature is an ALERT (someone is attacking), an
 * already-scanned ticket is a WARNING (probably a shared screenshot, possibly a busy gate). Mixing
 * them drowns the security signal in gate noise.
 */
export async function scanTicket(payload: string, gate: { actorId: bigint; ip?: string }): Promise<ScanResult> {
  const verified = verifyQrPayload(payload);
  if (!verified) {
    logger.error({ payloadPrefix: payload.slice(0, 12) }, "SECURITY: forged ticket scanned");
    return { valid: false, reason: "Invalid ticket signature", severity: "alert" };
  }

  const ticket = await db.ticket.findUnique({
    where: { qrPayload: payload },
    include: {
      booking: {
        select: { reference: true, status: true, user: { select: { fullName: true } }, schedule: { select: { event: { select: { title: true } } } } },
      },
    },
  });
  if (!ticket) {
    // A valid signature on an unknown ticket: the secret leaked, or the ticket predates a rotation.
    logger.error({ verified: { bookingId: verified.bookingId.toString() } }, "SECURITY: valid signature, unknown ticket");
    return { valid: false, reason: "Ticket not found", severity: "alert" };
  }
  if (ticket.voidedAt) return { valid: false, reason: "Ticket was cancelled", severity: "warning" };
  if (ticket.booking.status !== "CONFIRMED") return { valid: false, reason: `Booking is ${ticket.booking.status.toLowerCase()}`, severity: "warning" };
  if (ticket.scannedAt) return { valid: false, reason: `Already used at ${ticket.scannedAt.toISOString()}`, severity: "warning" };

  const admitted = await transaction(async (tx) => {
    const affected = await tx.$executeRaw`
      UPDATE ticket SET scanned_at = now() WHERE id = ${ticket.id} AND scanned_at IS NULL AND voided_at IS NULL`;
    if (affected === 0) return false;
    await audit(tx, { actorId: gate.actorId, action: "TICKET_SCAN", entityType: "ticket", entityId: ticket.id.toString(), after: { seat: ticket.seatLabel }, ipAddress: gate.ip });
    return true;
  });
  if (!admitted) return { valid: false, reason: "Already used", severity: "warning" };
  return {
    valid: true,
    seatLabel: ticket.seatLabel,
    reference: ticket.booking.reference,
    holderName: ticket.booking.user.fullName,
    eventTitle: ticket.booking.schedule.event.title,
  };
}
