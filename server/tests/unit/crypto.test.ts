import { describe, expect, it } from "vitest";
import { signEmailToken, signAccessToken, verifyAccessToken, verifyEmailToken } from "../../src/modules/auth/tokens.js";
import { hashPassword, verifyPassword } from "../../src/modules/auth/password.js";
import { checkoutSignature, verifyCheckoutSignature, verifyWebhookSignature, webhookSignature } from "../../src/modules/payment/signatures.js";
import { signQrPayload, verifyQrPayload } from "../../src/modules/ticket/qr.js";

describe("ticket QR payloads", () => {
  it("round-trips the ids and is unique per ticket (random nonce)", () => {
    const input = { bookingId: 42n, itemId: 7n, scheduleId: 3n };
    const a = signQrPayload(input);
    const b = signQrPayload(input);
    expect(a).not.toBe(b);
    expect(verifyQrPayload(a)).toEqual(input);
    expect(a.length).toBeLessThan(80); // dense QR codes scan badly on cracked screens
  });

  it("rejects any tampering", () => {
    const payload = signQrPayload({ bookingId: 1n, itemId: 1n, scheduleId: 1n });
    const [version, body, mac] = payload.split(".") as [string, string, string];
    const forgedBody = Buffer.from("999.1.1.nonce").toString("base64url");
    expect(verifyQrPayload(`${version}.${forgedBody}.${mac}`)).toBeNull();
    expect(verifyQrPayload(`v2.${body}.${mac}`)).toBeNull();
    expect(verifyQrPayload(`${version}.${body}.${mac.slice(0, -1)}A`)).toBeNull();
    expect(verifyQrPayload("garbage")).toBeNull();
  });
});

describe("gateway signatures", () => {
  const secret = "test_secret_value";

  it("verifies Razorpay's checkout scheme: HMAC(order|payment)", () => {
    const signature = checkoutSignature(secret, "order_1", "pay_1");
    expect(verifyCheckoutSignature(secret, "order_1", "pay_1", signature)).toBe(true);
    expect(verifyCheckoutSignature(secret, "order_1", "pay_2", signature)).toBe(false);
    expect(verifyCheckoutSignature(secret, "order_1", "pay_1", signature.slice(0, -1))).toBe(false);
  });

  it("verifies webhooks over the exact raw bytes, not re-serialised JSON", () => {
    const raw = '{"event":"payment.captured","payload":{"b":1,"a":2}}';
    const signature = webhookSignature(secret, raw);
    expect(verifyWebhookSignature(secret, Buffer.from(raw), signature)).toBe(true);
    const reserialised = JSON.stringify(JSON.parse(raw), Object.keys(JSON.parse(raw)).sort());
    expect(verifyWebhookSignature(secret, Buffer.from(reserialised), signature)).toBe(false);
    expect(verifyWebhookSignature(secret, Buffer.from(raw), undefined)).toBe(false);
  });
});

describe("tokens", () => {
  it("signs and verifies access tokens with pinned claims", async () => {
    const { token, expiresAt } = await signAccessToken({ id: 12n, role: "ADMIN", emailVerified: true });
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(await verifyAccessToken(token)).toEqual({ id: 12n, role: "ADMIN", emailVerified: true });
    await expect(verifyAccessToken(`${token}x`)).rejects.toMatchObject({ statusCode: 401 });
  });

  it("signs email verification links that expire and resist tampering", () => {
    const token = signEmailToken(99n);
    expect(verifyEmailToken(token)).toBe(99n);
    expect(verifyEmailToken(signEmailToken(99n, -1))).toBeNull();
    expect(verifyEmailToken(token.replace(/.$/, (c) => (c === "A" ? "B" : "A")))).toBeNull();
  });
});

describe("password hashing", () => {
  it("uses Argon2id and verifies only the right password", async () => {
    const hash = await hashPassword("correct-horse-battery");
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verifyPassword(hash, "correct-horse-battery")).toBe(true);
    expect(await verifyPassword(hash, "wrong-horse-battery")).toBe(false);
    expect(await verifyPassword("not-a-hash", "anything")).toBe(false);
  });
});
