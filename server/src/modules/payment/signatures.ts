import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Razorpay's two signature schemes (the mock gateway uses the same ones):
 *   checkout: HMAC_SHA256(order_id + "|" + payment_id, key_secret), returned to the BROWSER
 *   webhook:  HMAC_SHA256(raw_body, webhook_secret), sent by the gateway
 *
 * Comparisons are constant-time: `a === b` exits at the first differing byte, which leaks the
 * signature one byte at a time to anyone patient enough to measure. It costs one line to close.
 */
export function hmacHex(secret: string, data: string | Buffer): string {
  return createHmac("sha256", secret).update(data).digest("hex");
}

export function safeEqual(expected: string, given: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(given, "utf8");
  // timingSafeEqual throws on unequal lengths; length is not secret, so checking it first leaks nothing.
  return a.length === b.length && timingSafeEqual(a, b);
}

export function checkoutSignature(secret: string, orderId: string, paymentId: string): string {
  return hmacHex(secret, `${orderId}|${paymentId}`);
}

export function verifyCheckoutSignature(secret: string, orderId: string, paymentId: string, signature: string): boolean {
  return safeEqual(checkoutSignature(secret, orderId, paymentId), signature);
}

export function webhookSignature(secret: string, rawBody: string | Buffer): string {
  return hmacHex(secret, rawBody);
}

export function verifyWebhookSignature(secret: string, rawBody: Buffer, signature: string | undefined): boolean {
  if (!signature || !secret) return false;
  return safeEqual(webhookSignature(secret, rawBody), signature);
}
