import { createHash, randomBytes } from "node:crypto";
import { BadRequestError, ConflictError, NotFoundError } from "../../errors.js";
import { db, transaction } from "../../infra/db.js";
import type { GatewayPayment, GatewayRefund, PaymentGateway } from "./gateway.js";
import { checkoutSignature, verifyCheckoutSignature, verifyWebhookSignature, webhookSignature } from "./signatures.js";

const rid = (prefix: string) => `${prefix}_${randomBytes(9).toString("base64url")}`;

/**
 * A local stand-in for Razorpay with the same contract and the same signature schemes, so checkout,
 * verification, webhooks (including duplicates and late or lost deliveries), reconciliation and
 * refunds all run end to end without network access or credentials. Its ledger lives in the
 * mock_gateway_* tables so the API and the worker share one durable view, as they would of a real
 * provider. Refused in production unless explicitly allowed: it signs any payment it is asked to.
 */
export class MockGateway implements PaymentGateway {
  readonly name = "mock" as const;
  readonly provider = "MOCK" as const;
  readonly publicKey = "mock_key_local";

  constructor(private readonly secret: string) {}

  async createOrder(input: { amountMinor: number; currency: string; receipt: string }) {
    const id = rid("order_mock");
    await db.mockGatewayOrder.create({ data: { id, amountMinor: input.amountMinor, currency: input.currency, receipt: input.receipt } });
    return { orderId: id };
  }

  /**
   * What the customer does inside the checkout sheet. Returns what Razorpay's Checkout handler would
   * hand the browser: a payment id and, on success, the checkout signature.
   */
  async simulatePayment(orderId: string, outcome: "success" | "failure") {
    return transaction(async (tx) => {
      const [order] = await tx.$queryRaw<Array<{ id: string; amount_minor: number; currency: string }>>`
        SELECT id, amount_minor, currency FROM mock_gateway_order WHERE id = ${orderId} FOR UPDATE`;
      if (!order) throw new NotFoundError("Payment session");
      const captured = await tx.mockGatewayPayment.count({ where: { orderId, status: { in: ["captured", "refunded"] } } });
      if (captured > 0) throw new ConflictError("This order has already been paid", undefined, "ORDER_ALREADY_PAID");
      const payment = await tx.mockGatewayPayment.create({
        data: {
          id: rid("pay_mock"),
          orderId,
          status: outcome === "success" ? "captured" : "failed",
          amountMinor: order.amount_minor,
          currency: order.currency,
          errorDescription: outcome === "success" ? null : "Your card was declined by the issuing bank.",
        },
      });
      return { payment: this.toGatewayPayment(payment), signature: outcome === "success" ? checkoutSignature(this.secret, orderId, payment.id) : null };
    });
  }

  /** A Razorpay-shaped webhook body and its signature, exactly as the provider would send it. */
  buildWebhook(payment: GatewayPayment): { body: string; signature: string; eventId: string } {
    const event = payment.status === "captured" ? "payment.captured" : "payment.failed";
    const body = JSON.stringify({
      entity: "event",
      event,
      contains: ["payment"],
      payload: {
        payment: {
          entity: {
            id: payment.id,
            order_id: payment.orderId,
            status: payment.status,
            amount: payment.amountMinor,
            currency: payment.currency,
            error_description: payment.errorDescription,
          },
        },
      },
      created_at: Math.floor(Date.now() / 1000),
    });
    return { body, signature: webhookSignature(this.secret, body), eventId: rid("evt_mock") };
  }

  verifyCheckoutSignature(orderId: string, paymentId: string, signature: string) {
    return verifyCheckoutSignature(this.secret, orderId, paymentId, signature);
  }

  verifyWebhookSignature(rawBody: Buffer, signature: string | undefined) {
    return verifyWebhookSignature(this.secret, rawBody, signature);
  }

  private toGatewayPayment(p: { id: string; orderId: string; status: string; amountMinor: number; currency: string; errorDescription: string | null }): GatewayPayment {
    return {
      id: p.id,
      orderId: p.orderId,
      status: p.status as GatewayPayment["status"],
      amountMinor: p.amountMinor,
      currency: p.currency,
      errorDescription: p.errorDescription,
    };
  }

  async fetchPayment(paymentId: string) {
    const payment = await db.mockGatewayPayment.findUnique({ where: { id: paymentId } });
    if (!payment) throw new NotFoundError("Payment");
    return this.toGatewayPayment(payment);
  }

  async fetchOrderPayments(orderId: string) {
    const payments = await db.mockGatewayPayment.findMany({ where: { orderId }, orderBy: { createdAt: "asc" } });
    return payments.map((p) => this.toGatewayPayment(p));
  }

  async capturePayment(paymentId: string) {
    // Mock payments are captured on success (auto-capture); nothing to do.
    return this.fetchPayment(paymentId);
  }

  async refund(input: { paymentId: string; amountMinor: number; idempotencyKey: string; reason: string }): Promise<GatewayRefund> {
    // Deterministic id from the idempotency key: a retry finds the refund it already made.
    const refundId = `rfnd_mock_${createHash("sha256").update(input.idempotencyKey).digest("base64url").slice(0, 16)}`;
    return transaction(async (tx) => {
      const existing = await tx.mockGatewayRefund.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
      if (existing) return { refundId: existing.id, status: "processed" as const };
      const [payment] = await tx.$queryRaw<Array<{ amount_minor: number; refunded_minor: number; status: string }>>`
        SELECT amount_minor, refunded_minor, status FROM mock_gateway_payment WHERE id = ${input.paymentId} FOR UPDATE`;
      if (!payment) throw new NotFoundError("Payment");
      if (payment.status !== "captured" && payment.status !== "refunded") throw new BadRequestError("Only captured payments can be refunded");
      if (payment.refunded_minor + input.amountMinor > payment.amount_minor) throw new BadRequestError("Refund exceeds the captured amount");
      const refunded = payment.refunded_minor + input.amountMinor;
      await tx.mockGatewayPayment.update({
        where: { id: input.paymentId },
        data: { refundedMinor: refunded, status: refunded === payment.amount_minor ? "refunded" : "captured" },
      });
      await tx.mockGatewayRefund.create({ data: { id: refundId, paymentId: input.paymentId, idempotencyKey: input.idempotencyKey, amountMinor: input.amountMinor } });
      return { refundId, status: "processed" as const };
    });
  }
}
