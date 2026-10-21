import type { PaymentProviderName } from "@ticketforge/shared";
import { config } from "../../config.js";

/**
 * Payment gateway port. Booking and payment services talk only to this; Razorpay and the local mock
 * are adapters. The trust model it encodes:
 *   - a signature proves a message is AUTHENTIC (it came from the gateway, unmodified);
 *   - it says nothing about whether we already acted on it, or about CURRENT state (a captured
 *     payment can be refunded a minute later). For state, fetch from the gateway: ground truth.
 */
export type GatewayPaymentStatus = "created" | "authorized" | "captured" | "refunded" | "failed";

export interface GatewayPayment {
  id: string;
  orderId: string;
  status: GatewayPaymentStatus;
  amountMinor: number;
  currency: string;
  errorDescription: string | null;
}

export interface GatewayRefund {
  refundId: string;
  status: "pending" | "processed" | "failed";
}

export interface PaymentGateway {
  readonly name: PaymentProviderName;
  readonly provider: "MOCK" | "RAZORPAY";
  /** Publishable key for the browser checkout. Never the secret. */
  readonly publicKey: string;
  createOrder(input: { amountMinor: number; currency: string; receipt: string; notes: Record<string, string> }): Promise<{ orderId: string }>;
  verifyCheckoutSignature(orderId: string, paymentId: string, signature: string): boolean;
  verifyWebhookSignature(rawBody: Buffer, signature: string | undefined): boolean;
  fetchPayment(paymentId: string): Promise<GatewayPayment>;
  fetchOrderPayments(orderId: string): Promise<GatewayPayment[]>;
  capturePayment(paymentId: string, amountMinor: number, currency: string): Promise<GatewayPayment>;
  /** Must be idempotent on `idempotencyKey`: a retried refund after a crash must not refund twice. */
  refund(input: { paymentId: string; amountMinor: number; idempotencyKey: string; reason: string }): Promise<GatewayRefund>;
}

const gateways: Partial<Record<"MOCK" | "RAZORPAY", PaymentGateway>> = {};

export async function gatewayFor(provider: "MOCK" | "RAZORPAY"): Promise<PaymentGateway> {
  const existing = gateways[provider];
  if (existing) return existing;
  let created: PaymentGateway;
  if (provider === "RAZORPAY") {
    const { RazorpayGateway } = await import("./razorpay.gateway.js");
    const { keyId, keySecret, webhookSecret } = config.payments.razorpay;
    if (!keyId || !keySecret) throw new Error("Razorpay is not configured");
    created = new RazorpayGateway(keyId, keySecret, webhookSecret);
  } else {
    if (config.isProd && config.payments.provider !== "mock") throw new Error("The mock gateway is disabled in production");
    const { MockGateway } = await import("./mock.gateway.js");
    created = new MockGateway(config.payments.mockSecret);
  }
  gateways[provider] = created;
  return created;
}

/** The gateway new orders are created with. Existing payments use the provider they were made with. */
export function activeProvider(): "MOCK" | "RAZORPAY" {
  return config.payments.provider === "razorpay" ? "RAZORPAY" : "MOCK";
}

export function setGatewayForTests(provider: "MOCK" | "RAZORPAY", gateway: PaymentGateway | undefined) {
  if (gateway) gateways[provider] = gateway;
  else delete gateways[provider];
}
