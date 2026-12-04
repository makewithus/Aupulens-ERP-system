import { describe, it, expect, vi, beforeEach } from "vitest";
import crypto from "node:crypto";
import { NextRequest } from "next/server";
import {
  BILLING_CYCLE,
  ORGANIZATION_STATUS,
  ORGANIZATION_TIER,
  PLAN_KEY,
  SUBSCRIPTION_STATUS,
} from "@/lib/constants/statuses";
import { isPathAllowlisted } from "@/lib/middleware/moduleGate";
import { __setMockRazorpayData } from "@/lib/platform/billing/razorpayClient";

const {
  mockOrgFindOne,
  mockOrgUpdateOne,
  mockSubFindOne,
  mockSubFindOneAndUpdate,
  mockSubUpdateOne,
  mockPayFindOne,
  mockPayFindOneAndUpdate,
  mockEntFindOne,
  mockEntFindOneAndUpdate,
  mockResolveEntitlements,
  mockInvalidateEntitlementsCache,
  mockAppendSubscriptionEvent,
  mockInvoiceFindOne,
  mockInvoiceCreate,
  mockWebhookCreate,
  mockWebhookFindOne,
  mockWebhookFindOneAndUpdate,
  mockWebhookUpdateOne,
  mockEmitAlert,
  mockEmitAudit,
} = vi.hoisted(() => ({
  mockOrgFindOne: vi.fn(),
  mockOrgUpdateOne: vi.fn().mockResolvedValue({ modifiedCount: 1 }),
  mockSubFindOne: vi.fn(),
  mockSubFindOneAndUpdate: vi.fn(),
  mockSubUpdateOne: vi.fn().mockResolvedValue({ modifiedCount: 1 }),
  mockPayFindOne: vi.fn(),
  mockPayFindOneAndUpdate: vi.fn(),
  mockEntFindOne: vi.fn(),
  mockEntFindOneAndUpdate: vi.fn(),
  mockResolveEntitlements: vi.fn(),
  mockInvalidateEntitlementsCache: vi.fn(),
  mockAppendSubscriptionEvent: vi.fn().mockResolvedValue(true),
  mockInvoiceFindOne: vi.fn(),
  mockInvoiceCreate: vi.fn(),
  mockWebhookCreate: vi.fn(),
  mockWebhookFindOne: vi.fn(),
  mockWebhookFindOneAndUpdate: vi.fn(),
  mockWebhookUpdateOne: vi.fn().mockResolvedValue({ modifiedCount: 1 }),
  mockEmitAlert: vi.fn().mockResolvedValue(undefined),
  mockEmitAudit: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/models/admin/Organization", () => ({
  default: { findOne: mockOrgFindOne, updateOne: mockOrgUpdateOne },
}));
vi.mock("@/models/auth/User", () => ({
  default: { findById: vi.fn(() => ({ select: () => ({ lean: vi.fn().mockResolvedValue(null) }) })) },
}));
vi.mock("@/models/platform/Plan", () => ({
  default: { findOne: vi.fn(() => ({ lean: vi.fn().mockResolvedValue(null), select: () => ({ lean: vi.fn().mockResolvedValue(null) }) })), find: vi.fn(() => ({ lean: vi.fn().mockResolvedValue([]) })) },
}));
vi.mock("@/models/platform/PlatformSubscription", () => ({
  PLATFORM_SUBSCRIPTION_STATUS: { ACTIVE: "active", PAST_DUE: "past_due", CANCELED: "canceled" },
  default: {
    findOne: mockSubFindOne,
    findOneAndUpdate: mockSubFindOneAndUpdate,
    updateOne: mockSubUpdateOne,
  },
}));
vi.mock("@/models/platform/PlatformPayment", () => ({
  PLATFORM_PAYMENT_STATUS: { CAPTURED: "captured", FAILED: "failed", REFUNDED: "refunded" },
  default: {
    findOne: mockPayFindOne,
    findOneAndUpdate: mockPayFindOneAndUpdate,
  },
}));
vi.mock("@/models/platform/OrganizationEntitlement", () => ({
  default: {
    findOne: mockEntFindOne,
    findOneAndUpdate: mockEntFindOneAndUpdate,
    updateOne: vi.fn().mockResolvedValue({ modifiedCount: 1 }),
  },
}));
vi.mock("@/models/platform/PlatformInvoice", () => ({
  PLATFORM_INVOICE_STATUS: { PAID: "paid", VOID: "void", REFUNDED: "refunded" },
  default: { findOne: mockInvoiceFindOne, create: mockInvoiceCreate },
}));
vi.mock("@/models/platform/PlatformInvoiceCounter", () => ({
  getNextInvoiceNumber: vi.fn().mockResolvedValue("AUP-INV-2026-00099"),
}));
vi.mock("@/models/platform/PlatformWebhookEvent", () => ({
  WEBHOOK_EVENT_STATUS: { PENDING: "pending", PROCESSING: "processing", PROCESSED: "processed", FAILED: "failed" },
  default: {
    create: mockWebhookCreate,
    findOne: mockWebhookFindOne,
    findOneAndUpdate: mockWebhookFindOneAndUpdate,
    updateOne: mockWebhookUpdateOne,
  },
}));
vi.mock("@/lib/platform/entitlements/resolve", () => ({
  resolveEntitlements: mockResolveEntitlements,
  invalidateEntitlementsCache: mockInvalidateEntitlementsCache,
}));
vi.mock("@/lib/billing/appendSubscriptionEvent", () => ({
  appendSubscriptionEvent: mockAppendSubscriptionEvent,
}));
vi.mock("@/lib/platform/alerts/emit", () => ({ emitPlatformAlert: mockEmitAlert }));
vi.mock("@/lib/platform/audit/emit", () => ({ emitPlatformAuditEvent: mockEmitAudit }));
vi.mock("@/auth", () => ({ auth: vi.fn().mockResolvedValue({ user: { id: "u1", tenantId: "acme", role: "admin" } }) }));
vi.mock("@/lib/org/rbac", () => ({ requireOrgAdmin: vi.fn() }));

describe("Phase 4: SaaS Billing, Webhooks & Tax Invoices Hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.RAZORPAY_KEY_ID = "rzp_test_key";
    process.env.RAZORPAY_KEY_SECRET = "rzp_test_secret";
    process.env.RAZORPAY_PLAN_ID_PRO_MONTHLY = "plan_pro_monthly";
    __setMockRazorpayData([], [], []);
    mockOrgFindOne.mockReturnValue({ lean: vi.fn().mockResolvedValue({ subdomain: "acme", name: "Acme", status: ORGANIZATION_STATUS.ACTIVE }) });
    mockSubFindOne.mockReturnValue({ lean: vi.fn().mockResolvedValue(null) });
    mockPayFindOne.mockReturnValue({ lean: vi.fn().mockResolvedValue(null) });
    mockEntFindOne.mockReturnValue({ lean: vi.fn().mockResolvedValue(null) });
    mockSubFindOneAndUpdate.mockResolvedValue({ _id: "sub-1" });
    mockEntFindOneAndUpdate.mockResolvedValue({ tenantId: "acme" });
    mockInvoiceFindOne.mockResolvedValue(null);
    mockInvoiceCreate.mockImplementation(async (doc) => ({ _id: "inv-1", ...doc }));
  });

  it("allows /admin/billing and /api/platform/billing through moduleGate allowlist", () => {
    expect(isPathAllowlisted("/admin/billing")).toBe(true);
    expect(isPathAllowlisted("/api/platform/billing/checkout/create-order")).toBe(true);
    expect(isPathAllowlisted("/admin/users")).toBe(false);
  });

  it("blocks 'custom' target plan & suspended orgs in checkout/schedulePlanDowngrade", async () => {
    const { schedulePlanDowngrade, createCheckoutOrder, CheckoutError } = await import(
      "@/lib/platform/billing/checkoutService"
    );
    const { POST: downgradeRoute } = await import(
      "@/app/api/platform/billing/subscription/schedule-downgrade/route"
    );

    mockResolveEntitlements.mockResolvedValue({ planKey: PLAN_KEY.ENTERPRISE });
    await expect(
      schedulePlanDowngrade({ tenantId: "acme", targetPlanKey: PLAN_KEY.CUSTOM }),
    ).rejects.toThrow(CheckoutError);

    const routeRes = await downgradeRoute(
      new NextRequest("http://localhost/api/platform/billing/subscription/schedule-downgrade", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetPlanKey: PLAN_KEY.CUSTOM }),
      }),
    );
    expect(routeRes.status).toBe(400);

    // Suspended workspace refused at checkout
    mockOrgFindOne.mockReturnValueOnce({ lean: vi.fn().mockResolvedValue({ subdomain: "acme", status: ORGANIZATION_STATUS.SUSPENDED }) });
    await expect(
      createCheckoutOrder({ tenantId: "acme", targetPlanKey: PLAN_KEY.PRO, billingCycle: BILLING_CYCLE.MONTHLY }),
    ).rejects.toThrow(/suspended or archived/i);
  });

  it("activates PRO for a returning canceled Enterprise subscriber, clears stale AutoPay IDs, and syncs Organization", async () => {
    const { applyVerifiedOrderPayment } = await import("@/lib/platform/billing/checkoutService");

    __setMockRazorpayData(
      [
        {
          id: "pay_ret_1",
          entity: "payment",
          amount: 799900,
          currency: "INR",
          status: "captured",
          order_id: "order_ret_1",
          method: "upi",
          captured: true,
          created_at: Math.floor(Date.now() / 1000),
        },
      ],
      [],
      [
        {
          id: "order_ret_1",
          entity: "order",
          amount: 799900,
          amount_paid: 799900,
          amount_due: 0,
          currency: "INR",
          status: "paid",
          notes: { tenantId: "acme", targetPlanKey: PLAN_KEY.PRO, billingCycle: BILLING_CYCLE.MONTHLY },
          created_at: Math.floor(Date.now() / 1000),
        },
      ],
    );

    // Previous canceled Enterprise AutoPay subscription sits in DB
    mockSubFindOne.mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        _id: "sub_old_ent",
        tenantId: "acme",
        planKey: PLAN_KEY.ENTERPRISE,
        status: "canceled",
        razorpaySubscriptionId: "sub_old_rzp",
        razorpayPlanId: "plan_ent",
        updatedAt: new Date(Date.now() - 86_400_000),
      }),
    });

    const res = await applyVerifiedOrderPayment({
      tenantId: "acme",
      targetPlanKey: PLAN_KEY.PRO,
      billingCycle: BILLING_CYCLE.MONTHLY,
      razorpayPaymentId: "pay_ret_1",
      razorpayOrderId: "order_ret_1",
    });

    expect(res.success).toBe(true);
    expect(res.isDuplicate).toBeUndefined();
    expect(mockSubFindOneAndUpdate).toHaveBeenCalledWith(
      { tenantId: "acme" },
      expect.objectContaining({
        $set: expect.objectContaining({
          planKey: PLAN_KEY.PRO,
          status: "active",
          razorpaySubscriptionId: null,
          razorpayPlanId: null,
          gracePeriodEndsAt: null,
        }),
      }),
      expect.any(Object),
    );
    expect(mockOrgUpdateOne).toHaveBeenCalledWith(
      { subdomain: "acme" },
      {
        $set: {
          subscriptionStatus: SUBSCRIPTION_STATUS.ACTIVE,
          status: ORGANIZATION_STATUS.ACTIVE,
          isActive: true,
          tier: ORGANIZATION_TIER.PROFESSIONAL,
        },
      },
    );
  });

  it("refuses premature activation on subscription.authenticated without payment or prior active contract", async () => {
    const { applyRazorpaySubscriptionState } = await import("@/lib/platform/billing/recurringService");

    const nowSec = Math.floor(Date.now() / 1000);
    const res = await applyRazorpaySubscriptionState(
      {
        id: "sub_auth_only",
        entity: "subscription",
        plan_id: "plan_pro_monthly",
        status: "authenticated",
        current_start: nowSec,
        current_end: nowSec + 30 * 86400,
        ended_at: null,
        quantity: 1,
        charge_at: nowSec,
        total_count: 12,
        paid_count: 0,
        remaining_count: 12,
        notes: { tenantId: "acme", planKey: PLAN_KEY.PRO, billingCycle: BILLING_CYCLE.MONTHLY, razorpayPlanId: "plan_pro_monthly" },
      },
      undefined,
    );

    expect(res).toEqual({ applied: false, reason: "awaiting first charge activation" });
    expect(mockSubFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("guards webhook completion/failure updates with per-worker processingToken", async () => {
    const { processWebhookWithIdempotency } = await import("@/lib/platform/billing/idempotency");

    mockWebhookCreate.mockResolvedValueOnce({});
    await processWebhookWithIdempotency("evt_tok_1", "payment.captured", { id: "evt_tok_1" }, "acme", async () => "ok");

    const createDoc = mockWebhookCreate.mock.calls[0][0];
    expect(typeof createDoc.processingToken).toBe("string");
    expect(mockWebhookUpdateOne).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: "evt_tok_1",
        status: "processing",
        processingToken: createDoc.processingToken,
      }),
      expect.objectContaining({
        $set: expect.objectContaining({ status: "processed" }),
        $unset: { processingToken: 1 },
      }),
    );
  });

  it("reads org.settings.state/gstin/address for invoice IGST & guards getInvoiceById against invalid ObjectIds", async () => {
    const { createOrGetPlatformInvoice, getInvoiceById } = await import("@/lib/platform/billing/invoiceService");

    mockOrgFindOne.mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        name: "Delhi Corp",
        subdomain: "delhi-co",
        settings: {
          state: "Delhi",
          gstin: "07ABCDE1234F1Z5",
          addressLine1: "Connaught Place",
          city: "New Delhi",
          pincode: "110001",
        },
      }),
    });

    await createOrGetPlatformInvoice({
      tenantId: "delhi-co",
      razorpayPaymentId: "pay_inv_igst_1",
      planKey: PLAN_KEY.PRO,
      billingCycle: BILLING_CYCLE.MONTHLY,
      amount: 1180,
      amountPaise: 118000,
    });

    expect(mockInvoiceCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        taxBreakdown: { igst: 180, rate: 18 },
        customerDetails: expect.objectContaining({
          state: "Delhi",
          gstin: "07ABCDE1234F1Z5",
          address: "Connaught Place, New Delhi, Delhi, 110001",
        }),
      }),
    );

    expect(await getInvoiceById("not-an-objectid", "delhi-co")).toBeNull();
  });
});
