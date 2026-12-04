import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "node:crypto";
import { NextRequest } from "next/server";
import {
  calculateUpgradeAmount,
  createCheckoutOrder,
  completeCheckoutPayment,
  schedulePlanDowngrade,
  cancelScheduledPlanChange,
  CheckoutError,
} from "@/lib/platform/billing/checkoutService";
import {
  __setMockRazorpayData,
  verifyRazorpayCheckoutSignature,
  RazorpayClientError,
} from "@/lib/platform/billing/razorpayClient";
import {
  PLAN_KEY,
  BILLING_CYCLE,
} from "@/lib/constants/statuses";
import { PLATFORM_SUBSCRIPTION_STATUS } from "@/models/platform/PlatformSubscription";

// ── Hoisted mocks ─────────────────────────────────────────────────────────────
const {
  mockOrgFindOne,
  mockEntitlementFindOne,
  mockEntitlementFindOneAndUpdate,
  mockSubFindOne,
  mockSubFindOneAndUpdate,
  mockSubUpdateOne,
  mockPaymentFindOne,
  mockPaymentFindOneAndUpdate,
  mockAppendSubscriptionEvent,
  mockResolveEntitlements,
  mockInvalidateEntitlementsCache,
} = vi.hoisted(() => ({
  mockOrgFindOne: vi.fn(),
  mockEntitlementFindOne: vi.fn(),
  mockEntitlementFindOneAndUpdate: vi.fn(),
  mockSubFindOne: vi.fn(),
  mockSubFindOneAndUpdate: vi.fn(),
  mockSubUpdateOne: vi.fn(),
  mockPaymentFindOne: vi.fn(),
  mockPaymentFindOneAndUpdate: vi.fn(),
  mockAppendSubscriptionEvent: vi.fn(),
  mockResolveEntitlements: vi.fn(),
  mockInvalidateEntitlementsCache: vi.fn(),
}));

// Admin-managed Plan documents; tests set planStore.docs (default: none, i.e. catalogue prices).
const planStore = vi.hoisted(() => ({ docs: [] as Array<Record<string, any>> }));
vi.mock("@/models/platform/Plan", () => {
  const chain = (v: unknown) => ({ select: () => ({ lean: async () => v }), lean: async () => v });
  return {
    default: {
      findOne: (q: { key: string }) => chain(planStore.docs.find((d) => d.key === q.key) ?? null),
      find: () => chain(planStore.docs),
    },
  };
});
vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(undefined) }));

vi.mock("@/models/admin/Organization", () => ({
  default: {
    findOne: mockOrgFindOne,
  },
}));

vi.mock("@/models/platform/OrganizationEntitlement", () => ({
  default: {
    findOne: mockEntitlementFindOne,
    findOneAndUpdate: mockEntitlementFindOneAndUpdate,
  },
}));

vi.mock("@/models/platform/PlatformSubscription", () => ({
  PLATFORM_SUBSCRIPTION_STATUS: {
    ACTIVE: "active",
    PAST_DUE: "past_due",
    CANCELED: "canceled",
  },
  default: {
    findOne: mockSubFindOne,
    findOneAndUpdate: mockSubFindOneAndUpdate,
    updateOne: mockSubUpdateOne,
  },
}));

vi.mock("@/models/platform/PlatformPayment", () => ({
  PLATFORM_PAYMENT_STATUS: {
    CAPTURED: "captured",
    FAILED: "failed",
  },
  default: {
    findOne: mockPaymentFindOne,
    findOneAndUpdate: mockPaymentFindOneAndUpdate,
  },
}));

vi.mock("@/lib/billing/appendSubscriptionEvent", () => ({
  appendSubscriptionEvent: mockAppendSubscriptionEvent,
}));

vi.mock("@/lib/platform/entitlements/resolve", () => ({
  resolveEntitlements: mockResolveEntitlements,
  invalidateEntitlementsCache: mockInvalidateEntitlementsCache,
}));

vi.mock("@/lib/platform/billing/invoiceService", () => ({
  createOrGetPlatformInvoice: vi.fn().mockResolvedValue({
    _id: "inv_mock_123",
    invoiceNumber: "AUP-INV-2026-00001",
  }),
}));

// Server-created order as createCheckoutOrder writes it (PRO monthly, no proration).
function mockProOrder(id: string, notes: Record<string, string> = {}) {
  return {
    id,
    entity: "order" as const,
    amount: 799900,
    amount_paid: 799900,
    amount_due: 0,
    currency: "INR",
    status: "paid" as const,
    notes: { tenantId: "acme-corp", targetPlanKey: PLAN_KEY.PRO, billingCycle: BILLING_CYCLE.MONTHLY, catalogPrice: "7999", unusedCredit: "0", ...notes },
    created_at: 1700000000,
  };
}

describe("Phase 3 — Checkout, Upgrades & Plan Changes", () => {
  const TEST_KEY_SECRET = "rzp_test_secret_aupulens_xyz";

  beforeEach(() => {
    vi.clearAllMocks();
    __setMockRazorpayData([], [], []);
    process.env.RAZORPAY_KEY_ID = "rzp_test_key_123";
    process.env.RAZORPAY_KEY_SECRET = TEST_KEY_SECRET;

    mockOrgFindOne.mockReturnValue({
      lean: vi.fn().mockResolvedValue({ _id: "org_1", subdomain: "acme-corp" }),
    });

    mockResolveEntitlements.mockResolvedValue({
      planKey: PLAN_KEY.STARTER,
      modules: ["admin", "hr", "inventory"],
      limits: { maxUsers: 5 },
      featureFlags: {},
      source: "assigned",
    });

    mockSubFindOne.mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        tenantId: "acme-corp",
        planKey: PLAN_KEY.STARTER,
        billingCycle: BILLING_CYCLE.MONTHLY,
        amount: 999,
        currency: "INR",
        status: PLATFORM_SUBSCRIPTION_STATUS.ACTIVE,
        currentPeriodStart: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000), // 10 days ago
        currentPeriodEnd: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000), // 20 days left of 30
      }),
    });

    mockPaymentFindOne.mockReturnValue({ lean: vi.fn().mockResolvedValue(null) });
    mockEntitlementFindOne.mockReturnValue({ lean: vi.fn().mockResolvedValue(null) });
    mockSubFindOneAndUpdate.mockResolvedValue({ _id: "sub_doc_999" });
    mockPaymentFindOneAndUpdate.mockResolvedValue({ _id: "pay_doc_888" });
    mockEntitlementFindOneAndUpdate.mockResolvedValue({ _id: "ent_doc_777" });
    mockAppendSubscriptionEvent.mockResolvedValue(undefined);
  });

  describe("1. Authoritative Pricing & Proration Math", () => {
    it("returns full catalog price for initial subscription without active paid sub", () => {
      const pricing = calculateUpgradeAmount(null, PLAN_KEY.PRO, BILLING_CYCLE.MONTHLY);
      expect(pricing.catalogPrice).toBe(7999);
      expect(pricing.unusedCredit).toBe(0);
      expect(pricing.netAmount).toBe(7999);
      expect(pricing.amountPaise).toBe(799900);
      expect(pricing.currency).toBe("INR");
      expect(pricing.isProrated).toBe(false);
    });

    it("returns full annual catalog price when annual cycle is chosen", () => {
      const pricing = calculateUpgradeAmount(null, PLAN_KEY.PRO, BILLING_CYCLE.YEARLY);
      expect(pricing.catalogPrice).toBe(79990);
      expect(pricing.netAmount).toBe(79990);
      expect(pricing.amountPaise).toBe(7999000);
    });

    it("calculates prorated credit for mid-cycle upgrade on active paid monthly subscription", () => {
      const now = new Date("2026-10-15T00:00:00Z");
      const currentSub: any = {
        status: "active",
        billingCycle: "monthly",
        amount: 3000, // ₹3,000 paid for month
        currentPeriodStart: new Date("2026-10-01T00:00:00Z"),
        currentPeriodEnd: new Date("2026-10-31T00:00:00Z"), // 30 day cycle, 16 days remaining
      };

      // 16 days remaining out of 30: 3000 * (16 / 30) = 1600 credit
      const pricing = calculateUpgradeAmount(currentSub, PLAN_KEY.PRO, BILLING_CYCLE.MONTHLY, now);
      expect(pricing.catalogPrice).toBe(7999);
      expect(pricing.unusedCredit).toBeGreaterThan(0);
      expect(pricing.netAmount).toBe(pricing.catalogPrice - pricing.unusedCredit);
      expect(pricing.isProrated).toBe(true);
    });

    it("gives 0 credit when current subscription period is already expired", () => {
      const now = new Date("2026-11-05T00:00:00Z");
      const expiredSub: any = {
        status: "active",
        billingCycle: "monthly",
        amount: 3000,
        currentPeriodStart: new Date("2026-10-01T00:00:00Z"),
        currentPeriodEnd: new Date("2026-10-31T00:00:00Z"), // Expired 5 days ago
      };

      const pricing = calculateUpgradeAmount(expiredSub, PLAN_KEY.PRO, BILLING_CYCLE.MONTHLY, now);
      expect(pricing.unusedCredit).toBe(0);
      expect(pricing.netAmount).toBe(7999);
      expect(pricing.isProrated).toBe(false);
    });

    it("gives 0 credit when upgrading to annual billing (annual never receives prorated discount)", () => {
      const now = new Date("2026-10-15T00:00:00Z");
      const currentSub: any = {
        status: "active",
        billingCycle: "monthly",
        amount: 3000,
        currentPeriodStart: new Date("2026-10-01T00:00:00Z"),
        currentPeriodEnd: new Date("2026-10-31T00:00:00Z"),
      };

      const pricing = calculateUpgradeAmount(currentSub, PLAN_KEY.PRO, BILLING_CYCLE.YEARLY, now);
      expect(pricing.unusedCredit).toBe(0);
      expect(pricing.netAmount).toBe(79990);
      expect(pricing.isProrated).toBe(false);
    });

    it("gives 0 credit when current subscription has 0 amount or zero duration", () => {
      const now = new Date("2026-10-15T00:00:00Z");
      const freeSub: any = {
        status: "active",
        billingCycle: "monthly",
        amount: 0,
        currentPeriodStart: new Date("2026-10-01T00:00:00Z"),
        currentPeriodEnd: new Date("2026-10-01T00:00:00Z"),
      };

      const pricing = calculateUpgradeAmount(freeSub, PLAN_KEY.PRO, BILLING_CYCLE.MONTHLY, now);
      expect(pricing.unusedCredit).toBe(0);
      expect(pricing.netAmount).toBe(7999);
    });

    it("rejects pricing calculation for custom enterprise plans (requires sales)", () => {
      expect(() =>
        calculateUpgradeAmount(null, PLAN_KEY.CUSTOM as any, BILLING_CYCLE.MONTHLY),
      ).toThrow(/Custom plans cannot be self-checked out/);
    });

    it("rejects unknown plan keys", () => {
      expect(() =>
        calculateUpgradeAmount(null, "invalid_plan" as any, BILLING_CYCLE.MONTHLY),
      ).toThrow(/Unknown plan key/);
    });
  });

  describe("2. Checkout Order Creation", () => {
    it("creates authenticated order with exact paise amount", async () => {
      const result = await createCheckoutOrder({
        tenantId: "acme-corp",
        targetPlanKey: PLAN_KEY.PRO,
        billingCycle: BILLING_CYCLE.MONTHLY,
      });

      expect(result.order.id).toMatch(/^order_/);
      expect(result.order.amount).toBe(result.pricing.amountPaise);
      expect(result.keyId).toBe("rzp_test_key_123");
      expect(result.pricing.catalogPrice).toBe(7999);
    });

    describe("admin-managed pricing", () => {
      afterEach(() => {
        planStore.docs = [];
      });

      it("charges the Global Admin–approved price, and the customer plan list shows exactly that price", async () => {
        planStore.docs = [{ key: PLAN_KEY.PRO, priceMonthly: 8999, priceYearly: 89990, active: true }];
        const { getApprovedPriceList } = await import("@/lib/platform/billing/planPricing");

        const result = await createCheckoutOrder({ tenantId: "acme-corp", targetPlanKey: PLAN_KEY.PRO, billingCycle: BILLING_CYCLE.MONTHLY });
        const displayed = (await getApprovedPriceList())[PLAN_KEY.PRO].priceMonthly;

        expect(result.pricing.catalogPrice).toBe(8999);
        expect(displayed).toBe(result.pricing.catalogPrice);
        // The only difference between the displayed price and the charge is the explicit prorated credit.
        expect(result.order.amount).toBe(Math.round((displayed - result.pricing.unusedCredit) * 100));
      });

      it("refuses checkout for a plan the admin has deactivated", async () => {
        planStore.docs = [{ key: PLAN_KEY.PRO, priceMonthly: 7999, priceYearly: 79990, active: false }];
        await expect(
          createCheckoutOrder({ tenantId: "acme-corp", targetPlanKey: PLAN_KEY.PRO, billingCycle: BILLING_CYCLE.MONTHLY }),
        ).rejects.toMatchObject({ statusCode: 409 });
      });

      it("falls back to the catalogue price when no Plan document exists", async () => {
        const result = await createCheckoutOrder({ tenantId: "acme-corp", targetPlanKey: PLAN_KEY.PRO, billingCycle: BILLING_CYCLE.MONTHLY });
        expect(result.pricing.catalogPrice).toBe(7999);
      });

      it("credits an existing subscriber for what they actually paid, not the new price", () => {
        const now = new Date("2026-11-16T00:00:00Z"); // halfway through a 30-day period
        const pricing = calculateUpgradeAmount(
          {
            status: "active",
            billingCycle: "monthly",
            amount: 999, // paid at the old Starter price
            currentPeriodStart: new Date("2026-11-01T00:00:00Z"),
            currentPeriodEnd: new Date("2026-12-01T00:00:00Z"),
          } as any,
          PLAN_KEY.PRO,
          BILLING_CYCLE.MONTHLY,
          now,
          8999, // admin raised Pro
        );
        expect(pricing.catalogPrice).toBe(8999);
        expect(pricing.unusedCredit).toBe(499); // floor(999 × 0.5)
        expect(pricing.netAmount).toBe(8500);
      });
    });

    it("rejects order creation if tenant does not exist", async () => {
      mockOrgFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      });

      await expect(
        createCheckoutOrder({
          tenantId: "non-existent-tenant",
          targetPlanKey: PLAN_KEY.PRO,
        }),
      ).rejects.toThrow(CheckoutError);
    });

    it("rejects order creation if workspace is already on that exact plan and cycle", async () => {
      mockResolveEntitlements.mockResolvedValueOnce({
        planKey: PLAN_KEY.PRO,
      });
      mockSubFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          planKey: PLAN_KEY.PRO,
          billingCycle: BILLING_CYCLE.MONTHLY,
          status: "active",
        }),
      });

      await expect(
        createCheckoutOrder({
          tenantId: "acme-corp",
          targetPlanKey: PLAN_KEY.PRO,
          billingCycle: BILLING_CYCLE.MONTHLY,
        }),
      ).rejects.toThrow(/already on the pro plan/);
    });

    it("rejects checking out a downgrade through payment order", async () => {
      mockResolveEntitlements.mockResolvedValueOnce({
        planKey: PLAN_KEY.PRO, // currently on rank 3
      });

      await expect(
        createCheckoutOrder({
          tenantId: "acme-corp",
          targetPlanKey: PLAN_KEY.STARTER, // rank 1 (downgrade)
        }),
      ).rejects.toThrow(/Cannot checkout a downgrade/);
    });
  });

  describe("3. Payment Verification & Immediate Entitlement Activation", () => {
    it("rejects checkout verification if Razorpay modal signature is invalid", async () => {
      await expect(
        completeCheckoutPayment({
          tenantId: "acme-corp",
          targetPlanKey: PLAN_KEY.PRO,
          billingCycle: BILLING_CYCLE.MONTHLY,
          razorpayPaymentId: "pay_xyz_123",
          razorpayOrderId: "order_abc_456",
          razorpaySignature: "forged_signature_0000000000000000000000000000000000000000",
        }),
      ).rejects.toThrow(/Invalid Razorpay payment signature/);
    });

    it("rejects checkout verification if payment amount does not match authoritative catalog price", async () => {
      const orderId = "order_rzp_999";
      const paymentId = "pay_rzp_888";
      const validSignature = crypto
        .createHmac("sha256", TEST_KEY_SECRET)
        .update(`${orderId}|${paymentId}`)
        .digest("hex");

      // Attacker paid ₹100 instead of ₹7,999:
      __setMockRazorpayData([
        {
          id: paymentId,
          entity: "payment",
          amount: 10000, // ₹100 in paise
          currency: "INR",
          status: "captured",
          order_id: orderId,
          method: "upi",
          created_at: 1700000000,
        },
      ], undefined, [mockProOrder(orderId)]);

      await expect(
        completeCheckoutPayment({
          tenantId: "acme-corp",
          targetPlanKey: PLAN_KEY.PRO,
          billingCycle: BILLING_CYCLE.MONTHLY,
          razorpayPaymentId: paymentId,
          razorpayOrderId: orderId,
          razorpaySignature: validSignature,
        }),
      ).rejects.toThrow(/Amount mismatch/);
    });

    it("successfully verifies authentic payment and immediately activates entitlements", async () => {
      const orderId = "order_valid_777";
      const paymentId = "pay_valid_666";
      const validSignature = crypto
        .createHmac("sha256", TEST_KEY_SECRET)
        .update(`${orderId}|${paymentId}`)
        .digest("hex");

      // Without active paid sub, PRO monthly is 799900 paise
      mockSubFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      });

      __setMockRazorpayData([
        {
          id: paymentId,
          entity: "payment",
          amount: 799900,
          currency: "INR",
          status: "captured",
          order_id: orderId,
          method: "card",
          created_at: 1700000000,
        },
      ], undefined, [mockProOrder(orderId)]);

      const result = await completeCheckoutPayment({
        tenantId: "acme-corp",
        targetPlanKey: PLAN_KEY.PRO,
        billingCycle: BILLING_CYCLE.MONTHLY,
        razorpayPaymentId: paymentId,
        razorpayOrderId: orderId,
        razorpaySignature: validSignature,
      });

      expect(result.success).toBe(true);
      expect(result.planKey).toBe(PLAN_KEY.PRO);

      // Verifies atomic PlatformPayment recording
      expect(mockPaymentFindOneAndUpdate).toHaveBeenCalledWith(
        { razorpayPaymentId: paymentId },
        expect.objectContaining({
          $setOnInsert: expect.objectContaining({
            tenantId: "acme-corp",
            amount: 7999,
            currency: "INR",
          }),
          // $set so a row first recorded by the payment.failed webhook is promoted to captured
          $set: expect.objectContaining({ status: "captured" }),
        }),
        { upsert: true, new: true },
      );

      // Verifies atomic PlatformSubscription update
      expect(mockSubFindOneAndUpdate).toHaveBeenCalledWith(
        { tenantId: "acme-corp" },
        expect.objectContaining({
          $set: expect.objectContaining({
            planKey: PLAN_KEY.PRO,
            status: "active",
            billingCycle: "monthly",
          }),
        }),
        { upsert: true, new: true },
      );

      // Verifies immediate OrganizationEntitlement activation and pendingChange cleanup
      expect(mockEntitlementFindOneAndUpdate).toHaveBeenCalledWith(
        { tenantId: "acme-corp" },
        expect.objectContaining({
          $set: { tenantId: "acme-corp", planKey: PLAN_KEY.PRO, paidAccessEndsAt: expect.any(Date) },
          $unset: { pendingChange: 1 },
        }),
        { upsert: true, new: true },
      );

      // Verifies idempotent audit event
      expect(mockAppendSubscriptionEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: "acme-corp",
          type: "upgraded",
          externalEventId: `checkout_upgrade:${paymentId}`,
        }),
      );
    });

    it("repeated checkout verification for the same payment is idempotent and does not extend period", async () => {
      const orderId = "order_repeat_1";
      const paymentId = "pay_repeat_1";
      const validSignature = crypto
        .createHmac("sha256", TEST_KEY_SECRET)
        .update(`${orderId}|${paymentId}`)
        .digest("hex");

      // PlatformPayment was already recorded 5 days ago:
      const originalTime = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
      mockPaymentFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          razorpayPaymentId: paymentId,
          tenantId: "acme-corp",
          amount: 7999,
          currency: "INR",
          capturedAt: originalTime,
          createdAt: originalTime,
        }),
      });

      // Subscription already holds this exact payment ID:
      mockSubFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: "sub_existing_123",
          tenantId: "acme-corp",
          planKey: PLAN_KEY.PRO,
          currentPeriodStart: originalTime,
          currentPeriodEnd: new Date(originalTime.getTime() + 30 * 24 * 60 * 60 * 1000),
          metadata: {
            lastUpgradePaymentId: paymentId,
          },
        }),
      });

      // Entitlement is also already matching:
      mockEntitlementFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          tenantId: "acme-corp",
          planKey: PLAN_KEY.PRO,
        }),
      });

      const result = await completeCheckoutPayment({
        tenantId: "acme-corp",
        targetPlanKey: PLAN_KEY.PRO,
        billingCycle: BILLING_CYCLE.MONTHLY,
        razorpayPaymentId: paymentId,
        razorpayOrderId: orderId,
        razorpaySignature: validSignature,
      });

      expect(result.success).toBe(true);
      expect(result.isDuplicate).toBe(true);
      expect(result.planKey).toBe(PLAN_KEY.PRO);

      // Crucial: Subscription findOneAndUpdate must NOT be called again to extend period!
      expect(mockSubFindOneAndUpdate).not.toHaveBeenCalled();
    });

    it("stale payment replay arriving after a newer subscription update does not overwrite newer plan", async () => {
      const orderId = "order_old_1";
      const paymentId = "pay_old_1";
      const validSignature = crypto
        .createHmac("sha256", TEST_KEY_SECRET)
        .update(`${orderId}|${paymentId}`)
        .digest("hex");

      const oldTime = new Date("2026-10-01T00:00:00Z");
      const newerTime = new Date("2026-10-15T00:00:00Z");

      // Old payment recorded on Oct 1
      mockPaymentFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          razorpayPaymentId: paymentId,
          tenantId: "acme-corp",
          amount: 999,
          createdAt: oldTime,
        }),
      });

      // Workspace moved to ENTERPRISE with a newer payment on Oct 15
      mockSubFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: "sub_newer_456",
          tenantId: "acme-corp",
          planKey: PLAN_KEY.ENTERPRISE,
          updatedAt: newerTime,
          metadata: {
            lastUpgradePaymentId: "pay_newer_enterprise_2",
          },
        }),
      });

      const result = await completeCheckoutPayment({
        tenantId: "acme-corp",
        targetPlanKey: PLAN_KEY.STARTER,
        billingCycle: BILLING_CYCLE.MONTHLY,
        razorpayPaymentId: paymentId,
        razorpayOrderId: orderId,
        razorpaySignature: validSignature,
      });

      expect(result.success).toBe(true);
      expect(result.isDuplicate).toBe(true);
      expect(result.planKey).toBe(PLAN_KEY.ENTERPRISE); // Retains newer plan

      // Must not overwrite subscription or entitlements with old plan
      expect(mockSubFindOneAndUpdate).not.toHaveBeenCalled();
    });

    it("partial failure recovery: recovers safely from existing payment without pushing out subscription dates", async () => {
      const orderId = "order_crashed_1";
      const paymentId = "pay_crashed_1";
      const validSignature = crypto
        .createHmac("sha256", TEST_KEY_SECRET)
        .update(`${orderId}|${paymentId}`)
        .digest("hex");

      const capturedTime = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000); // Captured 3 days ago

      // Payment exists from first attempt before crash:
      mockPaymentFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          razorpayPaymentId: paymentId,
          tenantId: "acme-corp",
          amount: 7999,
          currency: "INR",
          capturedAt: capturedTime,
          createdAt: capturedTime,
        }),
      });

      // Subscription was not updated before crash (lastUpgradePaymentId is missing):
      mockSubFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: "sub_crashed_recover",
          tenantId: "acme-corp",
          planKey: PLAN_KEY.STARTER,
          metadata: {},
        }),
      });

      const result = await completeCheckoutPayment({
        tenantId: "acme-corp",
        targetPlanKey: PLAN_KEY.PRO,
        billingCycle: BILLING_CYCLE.MONTHLY,
        razorpayPaymentId: paymentId,
        razorpayOrderId: orderId,
        razorpaySignature: validSignature,
      });

      expect(result.success).toBe(true);
      expect(result.planKey).toBe(PLAN_KEY.PRO);
      expect(result.isDuplicate).toBe(true);

      // Verifies subscription period is anchored to original payment capturedTime, not now:
      expect(mockSubFindOneAndUpdate).toHaveBeenCalledWith(
        { tenantId: "acme-corp" },
        expect.objectContaining({
          $set: expect.objectContaining({
            planKey: PLAN_KEY.PRO,
            currentPeriodStart: capturedTime,
          }),
        }),
        { upsert: true, new: true },
      );
    });

    it("partial failure recovery: recovers when Subscription was updated but Entitlement was interrupted", async () => {
      const orderId = "order_crashed_between_sub_and_ent";
      const paymentId = "pay_crashed_between_sub_and_ent";
      const validSignature = crypto
        .createHmac("sha256", TEST_KEY_SECRET)
        .update(`${orderId}|${paymentId}`)
        .digest("hex");

      const capturedTime = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      const originalPeriodEnd = new Date(capturedTime.getTime() + 30 * 24 * 60 * 60 * 1000);

      // Payment exists:
      mockPaymentFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          razorpayPaymentId: paymentId,
          tenantId: "acme-corp",
          amount: 7999,
          currency: "INR",
          capturedAt: capturedTime,
          createdAt: capturedTime,
        }),
      });

      // Subscription was updated before crash:
      mockSubFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: "sub_crashed_partial",
          tenantId: "acme-corp",
          planKey: PLAN_KEY.PRO,
          currentPeriodStart: capturedTime,
          currentPeriodEnd: originalPeriodEnd,
          metadata: {
            lastUpgradePaymentId: paymentId,
          },
        }),
      });

      // BUT OrganizationEntitlement was NOT updated (still on STARTER):
      mockEntitlementFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          tenantId: "acme-corp",
          planKey: PLAN_KEY.STARTER,
        }),
      });

      const result = await completeCheckoutPayment({
        tenantId: "acme-corp",
        targetPlanKey: PLAN_KEY.PRO,
        billingCycle: BILLING_CYCLE.MONTHLY,
        razorpayPaymentId: paymentId,
        razorpayOrderId: orderId,
        razorpaySignature: validSignature,
      });

      expect(result.success).toBe(true);
      expect(result.planKey).toBe(PLAN_KEY.PRO);
      expect(result.isDuplicate).toBe(true);

      // Preserves existing period dates from subscription without pushing out end date:
      expect(mockSubFindOneAndUpdate).toHaveBeenCalledWith(
        { tenantId: "acme-corp" },
        expect.objectContaining({
          $set: expect.objectContaining({
            planKey: PLAN_KEY.PRO,
            currentPeriodStart: capturedTime,
            currentPeriodEnd: originalPeriodEnd,
          }),
        }),
        { upsert: true, new: true },
      );

      // Successfully recovers and activates OrganizationEntitlement:
      expect(mockEntitlementFindOneAndUpdate).toHaveBeenCalledWith(
        { tenantId: "acme-corp" },
        expect.objectContaining({
          $set: { tenantId: "acme-corp", planKey: PLAN_KEY.PRO, paidAccessEndsAt: expect.any(Date) },
          $unset: { pendingChange: 1 },
        }),
        { upsert: true, new: true },
      );

      expect(mockInvalidateEntitlementsCache).toHaveBeenCalledWith("acme-corp");
    });

    it("concurrent upgrade safety: fresh verification does not downgrade workspace if higher tier already activated", async () => {
      const orderId = "order_slow_pro";
      const paymentId = "pay_slow_pro";
      const validSignature = crypto
        .createHmac("sha256", TEST_KEY_SECRET)
        .update(`${orderId}|${paymentId}`)
        .digest("hex");

      // Initial check shows no previous payment record:
      mockPaymentFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      });

      // Initial sub check during pricing
      mockSubFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null),
      });

      __setMockRazorpayData([
        {
          id: paymentId,
          entity: "payment",
          amount: 799900,
          currency: "INR",
          status: "captured",
          order_id: orderId,
          method: "card",
          created_at: Math.floor(Date.now() / 1000) - 60, // paid 1 minute ago
        },
      ], undefined, [mockProOrder(orderId)]);

      // BUT in the database, a concurrent checkout to ENTERPRISE already finished:
      mockSubFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: "sub_enterprise_active",
          tenantId: "acme-corp",
          planKey: PLAN_KEY.ENTERPRISE,
          status: "active",
          metadata: {
            lastUpgradePaymentId: "pay_enterprise_fast",
          },
        }),
      });

      const result = await completeCheckoutPayment({
        tenantId: "acme-corp",
        targetPlanKey: PLAN_KEY.PRO,
        billingCycle: BILLING_CYCLE.MONTHLY,
        razorpayPaymentId: paymentId,
        razorpayOrderId: orderId,
        razorpaySignature: validSignature,
      });

      expect(result.success).toBe(true);
      expect(result.isDuplicate).toBe(true);
      expect(result.planKey).toBe(PLAN_KEY.ENTERPRISE); // Retains higher tier

      // Payment was durably recorded in ledger
      expect(mockPaymentFindOneAndUpdate).toHaveBeenCalled();

      // But Subscription and Entitlements were NOT downgraded to PRO:
      expect(mockSubFindOneAndUpdate).not.toHaveBeenCalled();
      expect(mockEntitlementFindOneAndUpdate).not.toHaveBeenCalled();
    });

    it("handles concurrent upsert E11000 race condition on PlatformPayment safely", async () => {
      const orderId = "order_race_upsert";
      const paymentId = "pay_race_upsert";
      const validSignature = crypto
        .createHmac("sha256", TEST_KEY_SECRET)
        .update(`${orderId}|${paymentId}`)
        .digest("hex");

      mockPaymentFindOne.mockReturnValueOnce({ lean: vi.fn().mockResolvedValue(null) });
      mockSubFindOne.mockReturnValueOnce({ lean: vi.fn().mockResolvedValue(null) });

      __setMockRazorpayData([
        {
          id: paymentId,
          entity: "payment",
          amount: 799900,
          currency: "INR",
          status: "captured",
          order_id: orderId,
          method: "card",
          created_at: 1700000000,
        },
      ], undefined, [mockProOrder(orderId)]);

      // Simulate MongoDB unique index E11000 race during upsert
      const duplicateKeyErr: any = new Error("E11000 duplicate key error collection: PlatformPayment");
      duplicateKeyErr.code = 11000;
      mockPaymentFindOneAndUpdate.mockRejectedValueOnce(duplicateKeyErr);

      // freshSub check returns null (no newer subscription)
      mockSubFindOne.mockReturnValueOnce({ lean: vi.fn().mockResolvedValue(null) });

      const result = await completeCheckoutPayment({
        tenantId: "acme-corp",
        targetPlanKey: PLAN_KEY.PRO,
        billingCycle: BILLING_CYCLE.MONTHLY,
        razorpayPaymentId: paymentId,
        razorpayOrderId: orderId,
        razorpaySignature: validSignature,
      });

      expect(result.success).toBe(true);
      expect(result.planKey).toBe(PLAN_KEY.PRO);
      // Subscription and entitlement writes proceed safely
      expect(mockSubFindOneAndUpdate).toHaveBeenCalled();
      expect(mockEntitlementFindOneAndUpdate).toHaveBeenCalled();
    });

    it("verifies against the amount priced into the order, not a re-derived proration that has since drifted", async () => {
      const orderId = "order_prorated_drift";
      const paymentId = "pay_prorated_drift";
      const validSignature = crypto
        .createHmac("sha256", TEST_KEY_SECRET)
        .update(`${orderId}|${paymentId}`)
        .digest("hex");

      mockPaymentFindOne.mockReturnValueOnce({ lean: vi.fn().mockResolvedValue(null) });
      mockSubFindOne.mockReturnValueOnce({ lean: vi.fn().mockResolvedValue(null) });
      mockSubFindOne.mockReturnValueOnce({ lean: vi.fn().mockResolvedValue(null) });

      // Order priced with ₹1,234 credit; re-pricing now would give the full ₹7,999.
      __setMockRazorpayData(
        [{ id: paymentId, entity: "payment", amount: 676500, currency: "INR", status: "captured", order_id: orderId, method: "card", created_at: 1700000000 }],
        undefined,
        [{ ...mockProOrder(orderId, { unusedCredit: "1234" }), amount: 676500 }],
      );

      const result = await completeCheckoutPayment({
        tenantId: "acme-corp",
        targetPlanKey: PLAN_KEY.PRO,
        billingCycle: BILLING_CYCLE.MONTHLY,
        razorpayPaymentId: paymentId,
        razorpayOrderId: orderId,
        razorpaySignature: validSignature,
      });

      expect(result.success).toBe(true);
      expect(mockPaymentFindOneAndUpdate).toHaveBeenCalledWith(
        { razorpayPaymentId: paymentId },
        expect.objectContaining({
          $setOnInsert: expect.objectContaining({
            amount: 6765,
            amountPaise: 676500,
            metadata: expect.objectContaining({ unusedCredit: 1234, isProrated: true }),
          }),
        }),
        expect.anything(),
      );
    });

    it("rejects a paid order that was created for a different tenant or plan", async () => {
      const orderId = "order_foreign";
      const paymentId = "pay_foreign";
      const validSignature = crypto
        .createHmac("sha256", TEST_KEY_SECRET)
        .update(`${orderId}|${paymentId}`)
        .digest("hex");

      __setMockRazorpayData(
        [{ id: paymentId, entity: "payment", amount: 799900, currency: "INR", status: "captured", order_id: orderId, method: "card", created_at: 1700000000 }],
        undefined,
        [mockProOrder(orderId, { tenantId: "other-tenant" })],
      );

      await expect(
        completeCheckoutPayment({
          tenantId: "acme-corp",
          targetPlanKey: PLAN_KEY.PRO,
          billingCycle: BILLING_CYCLE.MONTHLY,
          razorpayPaymentId: paymentId,
          razorpayOrderId: orderId,
          razorpaySignature: validSignature,
        }),
      ).rejects.toThrow(/does not match this tenant/);
      expect(mockPaymentFindOneAndUpdate).not.toHaveBeenCalled();
    });
  });

  describe("4. Scheduled Downgrades & Conflict Prevention", () => {
    it("schedules downgrade anchored to currentPeriodEnd without altering active planKey", async () => {
      const periodEnd = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000);
      mockResolveEntitlements.mockResolvedValueOnce({ planKey: PLAN_KEY.PRO });
      mockSubFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          currentPeriodEnd: periodEnd,
          status: "active",
        }),
      });
      mockEntitlementFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({ planKey: PLAN_KEY.PRO }),
      });
      mockEntitlementFindOneAndUpdate.mockResolvedValueOnce({
        _id: "ent_updated",
      });

      const result = await schedulePlanDowngrade({
        tenantId: "acme-corp",
        targetPlanKey: PLAN_KEY.STARTER,
      });

      expect(result.success).toBe(true);
      expect(result.targetPlanKey).toBe(PLAN_KEY.STARTER);
      expect(result.effectiveFrom.toISOString()).toBe(periodEnd.toISOString());

      // Verifies pendingChange set on OrganizationEntitlement
      expect(mockEntitlementFindOneAndUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: "acme-corp" }),
        expect.objectContaining({
          $set: {
            pendingChange: {
              planKey: PLAN_KEY.STARTER,
              effectiveFrom: periodEnd,
            },
          },
        }),
        { new: true },
      );

      // Verifies active subscription cancelAtPeriodEnd flag
      expect(mockSubUpdateOne).toHaveBeenCalledWith(
        { tenantId: "acme-corp", status: "active", planKey: PLAN_KEY.PRO },
        expect.objectContaining({
          $set: expect.objectContaining({
            cancelAtPeriodEnd: true,
            "metadata.pendingPlanKey": PLAN_KEY.STARTER,
          }),
        }),
      );

      expect(mockInvalidateEntitlementsCache).toHaveBeenCalledWith("acme-corp");
    });

    it("rejects scheduling downgrade to higher or equal tier", async () => {
      mockResolveEntitlements.mockResolvedValueOnce({ planKey: PLAN_KEY.STARTER });

      await expect(
        schedulePlanDowngrade({
          tenantId: "acme-corp",
          targetPlanKey: PLAN_KEY.PRO, // Higher rank
        }),
      ).rejects.toThrow(/Target plan must be lower than current plan/);
    });

    it("rejects conflicting pending change if different downgrade already scheduled", async () => {
      mockResolveEntitlements.mockResolvedValueOnce({ planKey: PLAN_KEY.BUSINESS });
      mockEntitlementFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          planKey: PLAN_KEY.BUSINESS,
          pendingChange: { planKey: PLAN_KEY.STARTER, effectiveFrom: new Date() },
        }),
      });

      await expect(
        schedulePlanDowngrade({
          tenantId: "acme-corp",
          targetPlanKey: PLAN_KEY.PRO, // Different pending target
        }),
      ).rejects.toThrow(/A conflicting plan change to "starter" is already scheduled/);
    });

    it("schedulePlanDowngrade: rejects with 409 if active plan was upgraded concurrently", async () => {
      mockResolveEntitlements.mockResolvedValueOnce({ planKey: PLAN_KEY.PRO });
      mockSubFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({ currentPeriodEnd: new Date(Date.now() + 10000), status: "active" }),
      });
      // Pre-check finds pro plan with no pending change
      mockEntitlementFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({ planKey: PLAN_KEY.PRO }),
      });
      // Conditional update fails because tenant was upgraded to enterprise concurrently
      mockEntitlementFindOneAndUpdate.mockResolvedValueOnce(null);
      mockEntitlementFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({ planKey: PLAN_KEY.ENTERPRISE }),
      });

      await expect(
        schedulePlanDowngrade({
          tenantId: "acme-corp",
          targetPlanKey: PLAN_KEY.STARTER,
        }),
      ).rejects.toThrow(/The workspace plan was changed concurrently/);
    });

    it("schedulePlanDowngrade: defaults to 1st of next month when workspace has no currentPeriodEnd", async () => {
      mockResolveEntitlements.mockResolvedValueOnce({ planKey: PLAN_KEY.PRO });
      mockSubFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue(null), // no active paid subscription
      });
      mockEntitlementFindOneAndUpdate.mockResolvedValueOnce({ _id: "ent_ok" });

      const result = await schedulePlanDowngrade({
        tenantId: "acme-corp",
        targetPlanKey: PLAN_KEY.STARTER,
      });

      expect(result.success).toBe(true);
      const expectedMonthFirst = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 1);
      expect(result.effectiveFrom.getFullYear()).toBe(expectedMonthFirst.getFullYear());
      expect(result.effectiveFrom.getMonth()).toBe(expectedMonthFirst.getMonth());
      expect(result.effectiveFrom.getDate()).toBe(1);
    });

    it("records a scheduled downgrade as scheduled, never as a completed downgrade", async () => {
      mockResolveEntitlements.mockResolvedValueOnce({ planKey: PLAN_KEY.PRO });
      mockSubFindOne.mockReturnValueOnce({ lean: vi.fn().mockResolvedValue(null) });
      mockEntitlementFindOneAndUpdate.mockResolvedValueOnce({ _id: "ent_ok" });

      await schedulePlanDowngrade({ tenantId: "acme-corp", targetPlanKey: PLAN_KEY.STARTER });

      expect(mockAppendSubscriptionEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "downgrade_scheduled",
          meta: expect.objectContaining({ toPlanKey: PLAN_KEY.STARTER, scheduled: true }),
        }),
      );
      expect(mockAppendSubscriptionEvent).not.toHaveBeenCalledWith(expect.objectContaining({ type: "downgraded" }));
    });

    it("records the cancellation of a scheduled change in billing history (only when one existed)", async () => {
      const effectiveFrom = new Date("2026-12-01T00:00:00Z");
      mockEntitlementFindOneAndUpdate.mockResolvedValueOnce({ pendingChange: { planKey: PLAN_KEY.STARTER, effectiveFrom } });
      await cancelScheduledPlanChange("acme-corp");
      expect(mockAppendSubscriptionEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "scheduled_change_canceled",
          meta: { toPlanKey: PLAN_KEY.STARTER, effectiveFrom: effectiveFrom.toISOString() },
        }),
      );

      mockAppendSubscriptionEvent.mockClear();
      mockEntitlementFindOneAndUpdate.mockResolvedValueOnce({ pendingChange: undefined });
      await cancelScheduledPlanChange("acme-corp");
      expect(mockAppendSubscriptionEvent).not.toHaveBeenCalled();
    });

    it("cancels scheduled downgrade and restores normal renewal", async () => {
      const result = await cancelScheduledPlanChange("acme-corp");
      expect(result.success).toBe(true);

      // Verifies pendingChange removed
      expect(mockEntitlementFindOneAndUpdate).toHaveBeenCalledWith(
        { tenantId: "acme-corp" },
        { $unset: { pendingChange: 1 } },
      );

      // Verifies subscription cancelAtPeriodEnd set back to false (non-AutoPay contracts only)
      expect(mockSubUpdateOne).toHaveBeenCalledWith(
        { tenantId: "acme-corp", status: "active", razorpaySubscriptionId: null },
        expect.objectContaining({
          $set: { cancelAtPeriodEnd: false },
          $unset: expect.objectContaining({
            "metadata.pendingPlanKey": 1,
          }),
        }),
      );

      expect(mockInvalidateEntitlementsCache).toHaveBeenCalledWith("acme-corp");
    });

    it("never clears an AutoPay cancellation when a scheduled change is canceled (no grace restored)", async () => {
      await cancelScheduledPlanChange("acme-corp");

      // The only write that can match an AutoPay contract must not touch cancelAtPeriodEnd.
      const autoPayWrites = mockSubUpdateOne.mock.calls.filter(
        ([filter]) => (filter as Record<string, unknown>).razorpaySubscriptionId !== null,
      );
      expect(autoPayWrites).toHaveLength(1);
      expect(autoPayWrites[0][0]).toMatchObject({ razorpaySubscriptionId: { $ne: null } });
      expect(autoPayWrites[0][1]).not.toHaveProperty("$set");
      for (const [filter, update] of mockSubUpdateOne.mock.calls) {
        if ((update as { $set?: object }).$set && "cancelAtPeriodEnd" in (update as { $set: object }).$set) {
          expect(filter).toMatchObject({ razorpaySubscriptionId: null });
        }
      }
    });
  });

  describe("5. Checkout Signature Verification Utility", () => {
    it("validates correct HMAC SHA-256 checkout signature in constant time", () => {
      const orderId = "order_xyz_111";
      const paymentId = "pay_xyz_222";
      const validSig = crypto
        .createHmac("sha256", TEST_KEY_SECRET)
        .update(`${orderId}|${paymentId}`)
        .digest("hex");

      expect(verifyRazorpayCheckoutSignature(orderId, paymentId, validSig, TEST_KEY_SECRET)).toBe(true);
    });

    it("rejects tampered or forged checkout signatures", () => {
      const orderId = "order_xyz_111";
      const paymentId = "pay_xyz_222";
      const forgedSig = "0000000000000000000000000000000000000000000000000000000000000000";

      expect(verifyRazorpayCheckoutSignature(orderId, paymentId, forgedSig, TEST_KEY_SECRET)).toBe(false);
    });
  });
});
