import { PaymentRequiredError, ServiceUnavailableError } from "../../errors.js";
import { logger } from "../../infra/logger.js";
import type { GatewayPayment, GatewayRefund, PaymentGateway } from "./gateway.js";
import { verifyCheckoutSignature, verifyWebhookSignature } from "./signatures.js";

const API = "https://api.razorpay.com/v1";

interface RazorpayPayment {
  id: string;
  order_id: string;
  status: GatewayPayment["status"];
  amount: number;
  currency: string;
  error_description?: string | null;
}

interface RazorpayRefund {
  id: string;
  status: "pending" | "processed" | "failed";
  notes?: Record<string, string> | unknown[];
}

/**
 * Razorpay over its REST API (Orders, Payments, Refunds) with HTTP Basic auth. Plain fetch with a
 * timeout: every call is made OUTSIDE any database transaction, so a slow gateway can never hold row
 * locks while a stadium queues behind them.
 */
export class RazorpayGateway implements PaymentGateway {
  readonly name = "razorpay" as const;
  readonly provider = "RAZORPAY" as const;
  private readonly auth: string;

  constructor(
    readonly publicKey: string,
    private readonly keySecret: string,
    private readonly webhookSecret: string,
  ) {
    this.auth = `Basic ${Buffer.from(`${publicKey}:${keySecret}`).toString("base64")}`;
  }

  private async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { Authorization: this.auth, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await response.text();
    if (!response.ok) {
      logger.error({ status: response.status, path, body: text.slice(0, 500) }, "Razorpay request failed");
      // An outage, throttling or a bad API key says nothing about the payment. As a 4xx it would be
      // recorded as the final outcome and a webhook would never be redelivered.
      if (response.status >= 500 || response.status === 429 || response.status === 401) {
        throw new ServiceUnavailableError("The payment provider is unavailable right now. Please try again.");
      }
      throw new PaymentRequiredError("The payment provider rejected the request", { status: response.status });
    }
    return JSON.parse(text) as T;
  }

  private map(p: RazorpayPayment): GatewayPayment {
    return { id: p.id, orderId: p.order_id, status: p.status, amountMinor: Number(p.amount), currency: p.currency, errorDescription: p.error_description ?? null };
  }

  async createOrder(input: { amountMinor: number; currency: string; receipt: string; notes: Record<string, string> }) {
    // amount in paise, an integer. receipt is our handle for spotting a duplicate order at the gateway.
    const order = await this.call<{ id: string }>("POST", "/orders", { amount: input.amountMinor, currency: input.currency, receipt: input.receipt, notes: input.notes });
    return { orderId: order.id };
  }

  verifyCheckoutSignature(orderId: string, paymentId: string, signature: string) {
    return verifyCheckoutSignature(this.keySecret, orderId, paymentId, signature);
  }

  verifyWebhookSignature(rawBody: Buffer, signature: string | undefined) {
    return verifyWebhookSignature(this.webhookSecret, rawBody, signature);
  }

  async fetchPayment(paymentId: string) {
    return this.map(await this.call<RazorpayPayment>("GET", `/payments/${encodeURIComponent(paymentId)}`));
  }

  async fetchOrderPayments(orderId: string) {
    const page = await this.call<{ items: RazorpayPayment[] }>("GET", `/orders/${encodeURIComponent(orderId)}/payments`);
    return page.items.map((p) => this.map(p));
  }

  async capturePayment(paymentId: string, amountMinor: number, currency: string) {
    try {
      return this.map(await this.call<RazorpayPayment>("POST", `/payments/${encodeURIComponent(paymentId)}/capture`, { amount: amountMinor, currency }));
    } catch (err) {
      // The browser callback and the webhook may capture at the same moment. The slower one is
      // refused, but the payment is captured all the same.
      const payment = await this.fetchPayment(paymentId);
      if (payment.status === "captured") return payment;
      throw err;
    }
  }

  async refund(input: { paymentId: string; amountMinor: number; idempotencyKey: string; reason: string }): Promise<GatewayRefund> {
    // Idempotency: look for a refund we already created with this key before creating another, so a
    // retry after a crash between "gateway refunded" and "we recorded it" never refunds twice.
    const existing = await this.call<{ items: RazorpayRefund[] }>("GET", `/payments/${encodeURIComponent(input.paymentId)}/refunds`);
    const match = existing.items.find((r) => !Array.isArray(r.notes) && (r.notes as Record<string, string> | undefined)?.idempotency_key === input.idempotencyKey);
    if (match) return { refundId: match.id, status: match.status };
    const refund = await this.call<RazorpayRefund>("POST", `/payments/${encodeURIComponent(input.paymentId)}/refund`, {
      amount: input.amountMinor,
      speed: "normal",
      receipt: input.idempotencyKey.slice(0, 40),
      notes: { idempotency_key: input.idempotencyKey, reason: input.reason.slice(0, 250) },
    });
    return { refundId: refund.id, status: refund.status };
  }
}
