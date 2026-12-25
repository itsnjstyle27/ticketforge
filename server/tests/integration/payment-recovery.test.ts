import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ServiceUnavailableError } from "../../src/errors.js";
import { db } from "../../src/infra/db.js";
import { cancelBooking } from "../../src/modules/booking/cancel.service.js";
import { confirmBooking } from "../../src/modules/booking/confirm.service.js";
import { type PaymentGateway, setGatewayForTests } from "../../src/modules/payment/gateway.js";
import { reconcilePayments } from "../../src/worker/jobs/reconciler.js";
import { bearer, createUser, drainOutbox, holdAndCheckout, idemKey, mockGateway, seedSchedule, testApp } from "../factories.js";

/** What happens to the money when the gateway, the worker or a second payment misbehaves. */
describe("payment recovery", () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await testApp();
  });
  afterAll(async () => {
    await app.close();
  });
  afterEach(() => setGatewayForTests("MOCK", undefined));

  /** The mock gateway with some of its methods replaced. */
  async function stubGateway(overrides: Partial<PaymentGateway>) {
    const real = await mockGateway();
    setGatewayForTests("MOCK", Object.assign(Object.create(real) as PaymentGateway, overrides));
  }
  const outage = async () => {
    throw new ServiceUnavailableError("The payment provider is unavailable");
  };

  async function checkoutFor(seats = 1) {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    const user = await createUser();
    const { hold, checkout } = await holdAndCheckout({ scheduleId, seatIds: seatIds.slice(0, seats), userId: user.id });
    return { scheduleId, user, hold, checkout, bookingId: BigInt(checkout.bookingId) };
  }

  async function paidBooking() {
    const ctx = await checkoutFor();
    const { payment } = await (await mockGateway()).simulatePayment(ctx.checkout.gatewayOrderId, "success");
    await confirmBooking({ gatewayOrderId: ctx.checkout.gatewayOrderId, gatewayPaymentId: payment.id, source: "client" });
    return { ...ctx, payment };
  }

  it("asks for a webhook again when the gateway is down, and confirms on the redelivery", async () => {
    const { checkout } = await checkoutFor();
    const gateway = await mockGateway();
    const { payment } = await gateway.simulatePayment(checkout.gatewayOrderId, "success");
    const hook = gateway.buildWebhook(payment);
    const deliver = () =>
      app.inject({ method: "POST", url: "/api/v1/webhooks/mock", headers: { "content-type": "application/json", "x-razorpay-signature": hook.signature, "x-razorpay-event-id": hook.eventId }, payload: hook.body });

    await stubGateway({ fetchPayment: outage });
    expect((await deliver()).statusCode).toBe(500);
    setGatewayForTests("MOCK", undefined);
    expect((await deliver()).json().status).toBe("ok");
    expect((await db.booking.findFirstOrThrow()).status).toBe("CONFIRMED");
  });

  it("lets a customer retry checkout with the same key after a temporary conflict or outage", async () => {
    const { scheduleId, seatIds } = await seedSchedule({ rows: 1, seatsPerRow: 5 });
    const user = await createUser();
    const headers = await bearer(user);
    const held = await app.inject({
      method: "POST",
      url: "/api/v1/holds",
      headers: { ...headers, "idempotency-key": idemKey() },
      payload: { scheduleId: scheduleId.toString(), seatIds: [seatIds[0]!.toString()] },
    });
    const key = idemKey();
    const checkout = () => app.inject({ method: "POST", url: "/api/v1/bookings", headers: { ...headers, "idempotency-key": key }, payload: { holdId: held.json().holdId } });

    await stubGateway({ createOrder: outage });
    expect((await checkout()).statusCode).toBe(503);
    // PostgreSQL reports a serialization failure (40001): the API answers 409 "please try again".
    await stubGateway({ createOrder: async () => Promise.reject(Object.assign(new Error("could not serialize access"), { code: "40001" })) });
    expect((await checkout()).json().error.code).toBe("CONFLICT_RETRY");
    setGatewayForTests("MOCK", undefined);
    expect((await checkout()).statusCode).toBe(201);
  });

  it("finishes a refund whose worker died between the gateway call and recording the result", async () => {
    const { user, bookingId } = await paidBooking();
    await cancelBooking({ bookingId, actorId: user.id });
    const refund = await db.refund.findFirstOrThrow();
    // The gateway made the refund and its id was stored, then the process was killed.
    const made = await (await mockGateway()).refund({ paymentId: refund.gatewayPaymentId, amountMinor: refund.amountMinor, idempotencyKey: refund.idempotencyKey, reason: refund.reason });
    await db.refund.update({ where: { id: refund.id }, data: { gatewayRefundId: made.refundId } });

    await drainOutbox();
    expect((await db.refund.findFirstOrThrow()).status).toBe("PROCESSED");
    expect((await db.booking.findUniqueOrThrow({ where: { id: bookingId } })).status).toBe("REFUNDED");
    expect(await db.mockGatewayRefund.count()).toBe(1);
  });

  it("does not issue tickets for a payment that was already refunded at the gateway", async () => {
    const { scheduleId, checkout, bookingId } = await checkoutFor();
    const { payment } = await (await mockGateway()).simulatePayment(checkout.gatewayOrderId, "success");
    await db.mockGatewayPayment.update({ where: { id: payment.id }, data: { status: "refunded", refundedMinor: payment.amountMinor } });

    await expect(confirmBooking({ gatewayOrderId: checkout.gatewayOrderId, gatewayPaymentId: payment.id, source: "webhook" })).rejects.toMatchObject({ statusCode: 402 });
    const booking = await db.booking.findUniqueOrThrow({ where: { id: bookingId }, include: { refunds: true, tickets: true } });
    expect(booking).toMatchObject({ status: "FAILED", refunds: [], tickets: [] });
    expect((await db.payment.findFirstOrThrow()).status).toBe("REFUNDED");
    expect(await db.seatInventory.count({ where: { scheduleId, status: "AVAILABLE" } })).toBe(5);
  });

  it("refunds the payment that bought the tickets, not a duplicate that is already going back", async () => {
    const { checkout, bookingId, user } = await checkoutFor();
    const gateway = await mockGateway();
    const second = await gateway.createOrder({ amountMinor: checkout.totalMinor, currency: "INR", receipt: checkout.reference });
    await db.payment.create({ data: { bookingId, provider: "MOCK", gatewayOrderId: second.orderId, amountMinor: checkout.totalMinor } });
    // The second tab's payment wins; the first tab's order (the lower payment id) is the duplicate.
    const kept = await gateway.simulatePayment(second.orderId, "success");
    const duplicate = await gateway.simulatePayment(checkout.gatewayOrderId, "success");
    await confirmBooking({ gatewayOrderId: second.orderId, gatewayPaymentId: kept.payment.id, source: "client" });
    await confirmBooking({ gatewayOrderId: checkout.gatewayOrderId, gatewayPaymentId: duplicate.payment.id, source: "client" });

    await cancelBooking({ bookingId, actorId: user.id });
    await drainOutbox();
    const refunds = await db.refund.findMany({ orderBy: { id: "asc" } });
    expect(refunds.map((r) => [r.gatewayPaymentId, r.status])).toEqual([
      [duplicate.payment.id, "PROCESSED"],
      [kept.payment.id, "PROCESSED"],
    ]);
  });

  it("still refunds a cancellation after a second capture on the same order was returned", async () => {
    const { checkout, bookingId, user, payment } = await paidBooking();
    const extra = await db.mockGatewayPayment.create({ data: { id: "pay_mock_extra", orderId: checkout.gatewayOrderId, status: "captured", amountMinor: payment.amountMinor, currency: "INR" } });
    await confirmBooking({ gatewayOrderId: checkout.gatewayOrderId, gatewayPaymentId: extra.id, source: "webhook" });
    await drainOutbox();
    expect((await db.payment.findFirstOrThrow()).status).toBe("CAPTURED"); // the payment for the tickets is untouched

    await cancelBooking({ bookingId, actorId: user.id });
    await drainOutbox();
    expect(await db.refund.count({ where: { gatewayPaymentId: payment.id, status: "PROCESSED" } })).toBe(1);
    expect((await db.payment.findFirstOrThrow()).status).toBe("REFUNDED");
  });

  it("checks every open order, however many abandoned ones came first", async () => {
    const { checkout, bookingId } = await checkoutFor();
    const gateway = await mockGateway();
    const paid = await db.payment.findFirstOrThrow();
    await db.payment.delete({ where: { id: paid.id } });
    await db.payment.createMany({ data: Array.from({ length: 120 }, (_, i) => ({ bookingId, provider: "MOCK" as const, gatewayOrderId: `order_abandoned_${i}`, amountMinor: checkout.totalMinor })) });
    await db.payment.create({ data: { bookingId, provider: "MOCK", gatewayOrderId: checkout.gatewayOrderId, amountMinor: checkout.totalMinor } });
    await gateway.simulatePayment(checkout.gatewayOrderId, "success");
    await db.$executeRaw`UPDATE payment SET created_at = now() - interval '5 minutes'`;

    expect(await reconcilePayments()).toMatchObject({ checked: 121, confirmed: 1 });
    expect((await db.booking.findUniqueOrThrow({ where: { id: bookingId } })).status).toBe("CONFIRMED");
  });

  it("does not count an order as confirmed when the gateway could not be asked", async () => {
    const { checkout } = await checkoutFor();
    await (await mockGateway()).simulatePayment(checkout.gatewayOrderId, "success");
    await db.$executeRaw`UPDATE payment SET created_at = now() - interval '5 minutes'`;
    await stubGateway({ fetchPayment: outage });
    expect((await reconcilePayments()).confirmed).toBe(0);
  });

  it("cancels with a reason as long as the form allows", async () => {
    const { bookingId } = await paidBooking();
    const admin = await createUser({ role: "ADMIN" });
    const res = await app.inject({ method: "POST", url: `/api/v1/admin/bookings/${bookingId}/cancel`, headers: await bearer(admin), payload: { reason: "x".repeat(255) } });
    expect(res.statusCode).toBe(200);
  });
});
