import { describe, it, expect, vi, beforeEach } from "vitest";
import crypto from "node:crypto";
import { NextRequest } from "next/server";
import { __setMockRazorpayData } from "@/lib/platform/billing/razorpayClient";

const { mockApplyOrder, mockApplySub, mockRenewalFailed, mockCanceled } = vi.hoisted(() => ({
  mockApplyOrder: vi.fn(),
  mockApplySub: vi.fn(),
  mockRenewalFailed: vi.fn(),
  mockCanceled: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/platform/billing/idempotency", () => ({
  processWebhookWithIdempotency: async (_id: string, _t: string, _p: unknown, _tenant: unknown, handler: () => Promise<unknown>) => ({
    isDuplicate: false,
    status: "executed",
    data: await handler(),
  }),
}));
vi.mock("@/lib/platform/billing/checkoutService", () => ({
  applyVerifiedOrderPayment: mockApplyOrder,
  CheckoutError: class CheckoutError extends Error {},
}));
vi.mock("@/lib/platform/billing/recurringService", () => ({
  applyRazorpaySubscriptionState: mockApplySub,
  markRenewalFailed: mockRenewalFailed,
  markRecurringCanceled: mockCanceled,
}));

import { POST } from "@/app/api/platform/billing/webhook/route";
import { CheckoutError } from "@/lib/platform/billing/checkoutService";

const SECRET = "whsec_test";

function signed(payload: object) {
  const body = JSON.stringify(payload);
  return new NextRequest("http://localhost/api/platform/billing/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-razorpay-signature": crypto.createHmac("sha256", SECRET).update(body).digest("hex"),
    },
    body,
  });
}

function captured(payment: Record<string, unknown>) {
  return signed({
    id: `evt_${Math.random()}`,
    event: "payment.captured",
    payload: { payment: { entity: { id: "pay_1", amount: 799900, currency: "INR", created_at: 1700000000, ...payment } } },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.RAZORPAY_WEBHOOK_SECRET = SECRET;
  __setMockRazorpayData([], [], [
    {
      id: "order_platform",
      entity: "order",
      amount: 799900,
      amount_paid: 799900,
      amount_due: 0,
      currency: "INR",
      status: "paid",
      notes: { tenantId: "acme-corp", targetPlanKey: "pro", billingCycle: "monthly" },
      created_at: 1700000000,
    },
    {
      id: "order_other",
      entity: "order",
      amount: 799900,
      amount_paid: 799900,
      amount_due: 0,
      currency: "INR",
      status: "paid",
      notes: {},
      created_at: 1700000000,
    },
  ]);
});

describe("webhook payment recovery uses only trusted associations", () => {
  it("recovers an abandoned checkout using the server-written order notes, ignoring payment notes", async () => {
    const res = await POST(captured({ order_id: "order_platform", notes: { tenantId: "attacker-tenant" } }));

    expect(res.status).toBe(200);
    expect(mockApplyOrder).toHaveBeenCalledWith({
      tenantId: "acme-corp",
      targetPlanKey: "pro",
      billingCycle: "monthly",
      razorpayPaymentId: "pay_1",
      razorpayOrderId: "order_platform",
    });
  });

  it("does not activate or record a payment with no order", async () => {
    const res = await POST(captured({ notes: { tenantId: "acme-corp" } }));
    expect((await res.json()).outcome).toMatch(/unassociated/);
    expect(mockApplyOrder).not.toHaveBeenCalled();
  });

  it("does not activate from an order that is not a platform checkout", async () => {
    const res = await POST(captured({ order_id: "order_other", notes: { tenantId: "acme-corp" } }));
    expect((await res.json()).outcome).toMatch(/unassociated/);
    expect(mockApplyOrder).not.toHaveBeenCalled();
  });

  it("leaves subscription payments to subscription events", async () => {
    await POST(captured({ order_id: "order_platform", subscription_id: "sub_rzp_1" }));
    expect(mockApplyOrder).not.toHaveBeenCalled();
  });

  it("acknowledges a business rejection (no retry storm) but surfaces infrastructure errors for retry", async () => {
    mockApplyOrder.mockRejectedValueOnce(new CheckoutError("stale downgrade"));
    const rejected = await POST(captured({ order_id: "order_platform" }));
    expect(rejected.status).toBe(200);
    expect((await rejected.json()).outcome).toMatch(/not applied/);

    mockApplyOrder.mockRejectedValueOnce(new Error("db down"));
    expect((await POST(captured({ order_id: "order_platform" }))).status).toBe(500);
  });
});

describe("webhook subscription events", () => {
  it("subscription.charged applies the signed subscription state with its payment", async () => {
    mockApplySub.mockResolvedValue({ applied: true });
    const subscription = { id: "sub_rzp_1", current_end: 1702592000 };
    const payment = { id: "pay_renew", amount: 799900 };
    await POST(signed({ id: "evt_c", event: "subscription.charged", payload: { subscription: { entity: subscription }, payment: { entity: payment } } }));
    expect(mockApplySub).toHaveBeenCalledWith(subscription, payment);
  });

  it("payment.failed on a one-time order changes nothing; on a subscription it starts grace", async () => {
    mockRenewalFailed.mockResolvedValue({ applied: true });

    await POST(signed({ id: "evt_f1", event: "payment.failed", payload: { payment: { entity: { id: "pay_f1", order_id: "order_platform" } } } }));
    expect(mockRenewalFailed).not.toHaveBeenCalled();

    await POST(signed({ id: "evt_f2", event: "payment.failed", payload: { payment: { entity: { id: "pay_f2", subscription_id: "sub_rzp_1" } } } }));
    expect(mockRenewalFailed).toHaveBeenCalledWith("sub_rzp_1");
  });
});
