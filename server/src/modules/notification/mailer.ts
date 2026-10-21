import { type Transporter, createTransport } from "nodemailer";
import { formatMinor } from "@ticketforge/shared";
import { config } from "../../config.js";
import { logger } from "../../infra/logger.js";

export interface Mail {
  to: string;
  subject: string;
  text: string;
}

let transport: Transporter | undefined;

/**
 * Email delivery, called only by the worker (from outbox events), never from a request path.
 * `console` prints to the worker log, which is how verification links appear in development.
 */
export async function sendMail(mail: Mail): Promise<void> {
  if (config.email.provider === "console") {
    logger.info({ to: mail.to, subject: mail.subject }, `EMAIL\n${mail.text}`);
    return;
  }
  transport ??= createTransport(config.email.smtpUrl!);
  await transport.sendMail({ from: config.email.from, to: mail.to, subject: mail.subject, text: mail.text });
}

export function verificationMail(input: { to: string; name: string; link: string }): Mail {
  return {
    to: input.to,
    subject: "Verify your TicketForge email",
    text: [`Hi ${input.name},`, "", "Confirm your email address to start booking:", input.link, "", "The link is valid for 24 hours."].join("\n"),
  };
}

export function confirmationMail(input: { to: string; name: string; reference: string; eventTitle: string; startsAt: Date; venue: string; seats: string[]; totalMinor: number; link: string }): Mail {
  const when = input.startsAt.toLocaleString("en-IN", { dateStyle: "full", timeStyle: "short", timeZone: "Asia/Kolkata" });
  return {
    to: input.to,
    subject: `Booking confirmed: ${input.eventTitle} (${input.reference})`,
    text: [
      `Hi ${input.name},`,
      "",
      `You're going to ${input.eventTitle}.`,
      `${when} at ${input.venue}`,
      `Seats: ${input.seats.join(", ")}`,
      `Paid: ${formatMinor(input.totalMinor)}`,
      "",
      `Your tickets: ${input.link}`,
      `Reference: ${input.reference}`,
    ].join("\n"),
  };
}

export function refundMail(input: { to: string; name: string; reference: string; amountMinor: number }): Mail {
  return {
    to: input.to,
    subject: `Refund processed for ${input.reference}`,
    text: [`Hi ${input.name},`, "", `We've refunded ${formatMinor(input.amountMinor)} for booking ${input.reference}.`, "Depending on your bank it can take 5-7 working days to appear."].join("\n"),
  };
}
