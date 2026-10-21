import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { config } from "../../config.js";

/**
 * Ticket QR payload: `v1.<base64url(bookingId.itemId.scheduleId.nonce)>.<mac>`
 *
 * Threats and defences:
 *   forgery     -> HMAC signature (needs the secret);
 *   duplication -> single-use scan (conditional UPDATE, see scan.service);
 *   enumeration -> a random nonce, so content cannot be derived from ids.
 *
 * Why an HMAC rather than a random token: it verifies OFFLINE. A gate scanner with flaky venue wifi
 * can check the signature locally and sync scan records later. Why not a JWT: QR density. A shorter
 * payload is a sparser code that still scans on a cracked screen in bad light; this is about a third
 * of the size.
 *
 * Rotation: sign with the current secret, verify against current and previous, retire the previous
 * after the last event whose tickets used it.
 */
const VERSION = "v1";
const MAC_LENGTH = 22; // 132 bits of base64url: ample, and keeps the code small

function mac(secret: string, body: string): string {
  return createHmac("sha256", secret).update(`${VERSION}.${body}`).digest("base64url").slice(0, MAC_LENGTH);
}

export function signQrPayload(input: { bookingId: bigint; itemId: bigint; scheduleId: bigint }): string {
  const nonce = randomBytes(8).toString("base64url");
  const body = Buffer.from(`${input.bookingId}.${input.itemId}.${input.scheduleId}.${nonce}`).toString("base64url");
  return `${VERSION}.${body}.${mac(config.tickets.qrSecrets[0]!, body)}`;
}

export interface VerifiedTicket {
  bookingId: bigint;
  itemId: bigint;
  scheduleId: bigint;
}

export function verifyQrPayload(payload: string): VerifiedTicket | null {
  const parts = payload.split(".");
  if (parts.length !== 3 || parts[0] !== VERSION) return null;
  const [, body, given] = parts as [string, string, string];
  const givenBuf = Buffer.from(given);
  const valid = config.tickets.qrSecrets.some((secret) => {
    const expected = Buffer.from(mac(secret, body));
    return expected.length === givenBuf.length && timingSafeEqual(expected, givenBuf);
  });
  if (!valid) return null;
  const [bookingId, itemId, scheduleId] = Buffer.from(body, "base64url").toString("utf8").split(".");
  if (![bookingId, itemId, scheduleId].every((v) => v && /^\d+$/.test(v))) return null;
  return { bookingId: BigInt(bookingId!), itemId: BigInt(itemId!), scheduleId: BigInt(scheduleId!) };
}
