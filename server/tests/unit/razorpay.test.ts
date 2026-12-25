import { afterEach, describe, expect, it, vi } from "vitest";
import { RazorpayGateway } from "../../src/modules/payment/razorpay.gateway.js";

/** Only the HTTP call is stubbed: these tests pin how the gateway's answers are read. */
describe("the Razorpay client", () => {
  const gateway = new RazorpayGateway("rzp_test_key", "secret", "webhook_secret");
  const payment = (status: string) => ({ id: "pay_1", order_id: "order_1", status, amount: 50_000, currency: "INR" });
  const answer = (...responses: Array<[status: number, body: unknown]>) => {
    const fetchMock = vi.fn();
    for (const [status, body] of responses) fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };
  afterEach(() => vi.unstubAllGlobals());

  it.each([500, 502, 429, 401])("treats HTTP %i as temporary, not as a payment outcome", async (status) => {
    answer([status, { error: {} }]);
    await expect(gateway.fetchPayment("pay_1")).rejects.toMatchObject({ statusCode: 503 });
  });

  it("treats a refused request as final", async () => {
    answer([400, { error: { description: "The id provided does not exist" } }]);
    await expect(gateway.fetchPayment("pay_x")).rejects.toMatchObject({ statusCode: 402 });
  });

  it("accepts a payment that someone else captured first", async () => {
    answer([400, { error: { description: "This payment has already been captured" } }], [200, payment("captured")]);
    expect((await gateway.capturePayment("pay_1", 50_000, "INR")).status).toBe("captured");
  });

  it("still fails when the capture was refused and the payment is not captured", async () => {
    answer([400, { error: { description: "Capture amount must match" } }], [200, payment("authorized")]);
    await expect(gateway.capturePayment("pay_1", 1, "INR")).rejects.toMatchObject({ statusCode: 402 });
  });

  it("finds a refund it already made instead of making another", async () => {
    const fetchMock = answer([200, { items: [{ id: "rfnd_1", status: "processed", notes: { idempotency_key: "cancel-1" } }] }]);
    expect(await gateway.refund({ paymentId: "pay_1", amountMinor: 100, idempotencyKey: "cancel-1", reason: "test" })).toEqual({ refundId: "rfnd_1", status: "processed" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
