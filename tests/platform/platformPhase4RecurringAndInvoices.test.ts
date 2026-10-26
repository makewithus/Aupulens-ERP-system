import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  createRazorpaySubscription,
  cancelRazorpaySubscription,
  __setMockRazorpayData,
  RazorpayClientError,
} from "@/lib/platform/billing/razorpayClient";
import {
  createOrGetPlatformInvoice,
  calculateTaxBreakdown,
  getTenantInvoices,
  getInvoiceById,
} from "@/lib/platform/billing/invoiceService";
import { buildPlatformInvoicePdf } from "@/lib/platform/billing/invoicePdf";
import { runScheduledBillingOperations } from "@/lib/platform/billing/scheduledWorker";
import { getPlatformFinancialMetrics } from "@/lib/platform/billing/analyticsService";
import { PLAN_KEY, BILLING_CYCLE } from "@/lib/constants/statuses";
import { PLATFORM_SUBSCRIPTION_STATUS } from "@/models/platform/PlatformSubscription";

// ── Hoisted Mocks ─────────────────────────────────────────────────────────────
const {
  mockInvoiceFindOne,
  mockInvoiceCreate,
  mockInvoiceFind,
  mockInvoiceCountDocuments,
  mockCounterFindOneAndUpdate,
  mockSubFind,
  mockSubFindOne,
  mockSubFindOneAndUpdate,
  mockSubUpdateOne,
  mockSubCountDocuments,
  mockPayFind,
  mockPayFindOne,
  mockPayFindOneAndUpdate,
  mockPayCountDocuments,
  mockPayAggregate,
  mockEntFind,
  mockEntFindOneAndUpdate,
  mockOrgFindOne,
  mockAppendSubscriptionEvent,
  mockInvalidateEntitlementsCache,
} = vi.hoisted(() => ({
  mockInvoiceFindOne: vi.fn(),
  mockInvoiceCreate: vi.fn(),
  mockInvoiceFind: vi.fn(),
  mockInvoiceCountDocuments: vi.fn(),
  mockCounterFindOneAndUpdate: vi.fn(),
  mockSubFind: vi.fn(),
  mockSubFindOne: vi.fn(),
  mockSubFindOneAndUpdate: vi.fn(),
  mockSubUpdateOne: vi.fn(),
  mockSubCountDocuments: vi.fn(),
  mockPayFind: vi.fn(),
  mockPayFindOne: vi.fn(),
  mockPayFindOneAndUpdate: vi.fn(),
  mockPayCountDocuments: vi.fn(),
  mockPayAggregate: vi.fn(),
  mockEntFind: vi.fn(),
  mockEntFindOneAndUpdate: vi.fn(),
  mockOrgFindOne: vi.fn(),
  mockAppendSubscriptionEvent: vi.fn(),
  mockInvalidateEntitlementsCache: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(undefined) }));

vi.mock("@/models/platform/PlatformInvoice", () => ({
  PLATFORM_INVOICE_STATUS: {
    PAID: "paid",
    VOID: "void",
    REFUNDED: "refunded",
  },
  default: {
    findOne: mockInvoiceFindOne,
    create: mockInvoiceCreate,
    find: mockInvoiceFind,
    countDocuments: mockInvoiceCountDocuments,
  },
}));

vi.mock("@/models/platform/PlatformInvoiceCounter", () => ({
  getNextInvoiceNumber: vi.fn().mockResolvedValue("AUP-INV-2026-00042"),
  default: {
    findOneAndUpdate: mockCounterFindOneAndUpdate,
  },
}));

vi.mock("@/models/platform/PlatformSubscription", () => ({
  PLATFORM_SUBSCRIPTION_STATUS: {
    ACTIVE: "active",
    PAST_DUE: "past_due",
    CANCELED: "canceled",
  },
  default: {
    find: mockSubFind,
    findOne: mockSubFindOne,
    findOneAndUpdate: mockSubFindOneAndUpdate,
    updateOne: mockSubUpdateOne,
    countDocuments: mockSubCountDocuments,
  },
}));

vi.mock("@/models/platform/PlatformPayment", () => ({
  PLATFORM_PAYMENT_STATUS: {
    CAPTURED: "captured",
    FAILED: "failed",
    REFUNDED: "refunded",
  },
  default: {
    find: mockPayFind,
    findOne: mockPayFindOne,
    findOneAndUpdate: mockPayFindOneAndUpdate,
    countDocuments: mockPayCountDocuments,
    aggregate: mockPayAggregate,
  },
}));

vi.mock("@/models/platform/OrganizationEntitlement", () => ({
  default: {
    find: mockEntFind,
    findOneAndUpdate: mockEntFindOneAndUpdate,
  },
}));

vi.mock("@/models/admin/Organization", () => ({
  default: {
    findOne: mockOrgFindOne,
  },
}));

vi.mock("@/lib/billing/appendSubscriptionEvent", () => ({
  appendSubscriptionEvent: mockAppendSubscriptionEvent,
}));

vi.mock("@/lib/platform/entitlements/resolve", () => ({
  invalidateEntitlementsCache: mockInvalidateEntitlementsCache,
}));

describe("Phase 4 — Recurring Billing, Invoices & Admin Operations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __setMockRazorpayData([], [], []);
    process.env.RAZORPAY_KEY_ID = "rzp_test_key_123";
    process.env.RAZORPAY_KEY_SECRET = "rzp_test_secret_456";

    mockOrgFindOne.mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        name: "Acme Corporation",
        subdomain: "acme-corp",
        contactEmail: "billing@acme.com",
      }),
    });
  });

  describe("1. Razorpay Subscriptions API Integration", () => {
    it("creates recurring subscription via mock client registry", async () => {
      __setMockRazorpayData([], [], []);

      const sub = await createRazorpaySubscription({
        planId: "plan_pro_monthly_123",
        totalCount: 60,
        notes: { tenantId: "acme-corp", planKey: "pro" },
      });

      expect(sub.id).toMatch(/^sub_mock_/);
      expect(sub.plan_id).toBe("plan_pro_monthly_123");
      expect(sub.status).toBe("created");
      expect(sub.notes?.tenantId).toBe("acme-corp");
    });

    it("rejects recurring subscription creation with empty planId", async () => {
      await expect(
        createRazorpaySubscription({ planId: "" }),
      ).rejects.toThrow(RazorpayClientError);
    });

    it("cancels recurring subscription via mock client registry", async () => {
      __setMockRazorpayData(
        [],
        [
          {
            id: "sub_mock_active_1",
            entity: "subscription",
            plan_id: "plan_pro_monthly",
            status: "active",
            current_start: 1700000000,
            current_end: 1702592000,
            ended_at: null,
            quantity: 1,
            charge_at: null,
            total_count: 12,
            paid_count: 3,
            remaining_count: 9,
          },
        ],
        [],
      );

      const result = await cancelRazorpaySubscription("sub_mock_active_1", false);
      expect(result.status).toBe("cancelled");
      expect(result.ended_at).toBeDefined();
    });
  });

  describe("2. Platform Invoices & Tax Breakdowns", () => {
    it("calculates isolated 18% GST breakdown for intra-state (Karnataka)", () => {
      const { subtotal, taxAmount, taxBreakdown } = calculateTaxBreakdown(
        1180,
        "Karnataka",
        "Karnataka",
      );

      expect(subtotal).toBe(1000);
      expect(taxAmount).toBe(180);
      expect(taxBreakdown.cgst).toBe(90);
      expect(taxBreakdown.sgst).toBe(90);
      expect(taxBreakdown.igst).toBeUndefined();
      expect(taxBreakdown.rate).toBe(18);
    });

    it("calculates isolated 18% GST breakdown for inter-state (Maharashtra)", () => {
      const { subtotal, taxAmount, taxBreakdown } = calculateTaxBreakdown(
        1180,
        "Maharashtra",
        "Karnataka",
      );

      expect(subtotal).toBe(1000);
      expect(taxAmount).toBe(180);
      expect(taxBreakdown.igst).toBe(180);
      expect(taxBreakdown.cgst).toBeUndefined();
      expect(taxBreakdown.sgst).toBeUndefined();
    });

    it("returns zero tax for zero amount without throwing", () => {
      const res = calculateTaxBreakdown(0);
      expect(res.subtotal).toBe(0);
      expect(res.taxAmount).toBe(0);
    });

    it("creates durable PlatformInvoice with sequential number", async () => {
      mockInvoiceFindOne.mockResolvedValueOnce(null); // not previously created
      mockInvoiceCreate.mockImplementationOnce(async (doc) => ({
        _id: "inv_doc_123",
        ...doc,
      }));

      const invoice = await createOrGetPlatformInvoice({
        tenantId: "acme-corp",
        razorpayPaymentId: "pay_xyz_999",
        planKey: "pro",
        billingCycle: "monthly",
        amount: 7999,
        amountPaise: 799900,
      });

      expect(invoice.invoiceNumber).toBe("AUP-INV-2026-00042");
      expect(invoice.tenantId).toBe("acme-corp");
      expect(invoice.amount).toBe(7999);
      expect(invoice.status).toBe("paid");
      expect(mockInvoiceCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          invoiceNumber: "AUP-INV-2026-00042",
          razorpayPaymentId: "pay_xyz_999",
          planKey: "pro",
        }),
      );
    });

    it("idempotently returns existing PlatformInvoice if already generated for payment", async () => {
      const existing = {
        _id: "inv_existing_888",
        invoiceNumber: "AUP-INV-2026-00001",
        razorpayPaymentId: "pay_duplicate_1",
        amount: 7999,
      };
      mockInvoiceFindOne.mockResolvedValueOnce(existing);

      const invoice = await createOrGetPlatformInvoice({
        tenantId: "acme-corp",
        razorpayPaymentId: "pay_duplicate_1",
        planKey: "pro",
        billingCycle: "monthly",
        amount: 7999,
        amountPaise: 799900,
      });

      expect(invoice).toBe(existing);
      expect(mockInvoiceCreate).not.toHaveBeenCalled();
    });

    it("generates valid PDF binary buffer from PlatformInvoice", async () => {
      const invoiceData: any = {
        invoiceNumber: "AUP-INV-2026-00042",
        tenantId: "acme-corp",
        planName: "Pro Tier",
        billingCycle: "monthly",
        amount: 7999,
        subtotal: 6778.81,
        taxAmount: 1220.19,
        taxBreakdown: { cgst: 610.1, sgst: 610.09, rate: 18 },
        currency: "INR",
        status: "paid",
        paidAt: new Date(),
        billingPeriodStart: new Date(),
        billingPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        razorpayPaymentId: "pay_pdf_test_123",
        customerDetails: {
          name: "Acme Corporation",
          email: "billing@acme.com",
          state: "Karnataka",
        },
        sellerDetails: {
          name: "Aupulens Enterprises Private Limited",
          address: "Bengaluru, Karnataka, India",
          sacCode: "998311",
        },
      };

      const pdfBytes = await buildPlatformInvoicePdf(invoiceData);
      expect(pdfBytes).toBeInstanceOf(Uint8Array);
      expect(pdfBytes.byteLength).toBeGreaterThan(1000);

      // Verify PDF magic header "%PDF-"
      const header = Buffer.from(pdfBytes.slice(0, 5)).toString("utf8");
      expect(header).toBe("%PDF-");
    });
  });

  describe("3. Scheduled Worker & Expiration Handler", () => {
    it("activates matured scheduled plan changes when effectiveFrom arrives", async () => {
      const now = new Date("2026-11-01T00:00:00Z");
      const maturedTime = new Date("2026-10-31T23:59:59Z");

      mockEntFind.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          {
            tenantId: "acme-corp",
            planKey: "pro",
            pendingChange: {
              planKey: "starter",
              effectiveFrom: maturedTime,
            },
          },
        ]),
      });

      // Conditional atomic update succeeds
      mockEntFindOneAndUpdate.mockResolvedValueOnce({
        tenantId: "acme-corp",
        planKey: "starter",
      });

      // No expired past_due subscriptions
      mockSubFind.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([]),
      });

      const result = await runScheduledBillingOperations(now);

      expect(result.processedDowngrades).toBe(1);
      expect(result.expiredSubscriptions).toBe(0);

      // Verifies atomic transition query matched exact pending plan and date
      expect(mockEntFindOneAndUpdate).toHaveBeenCalledWith(
        {
          tenantId: "acme-corp",
          "pendingChange.planKey": "starter",
          "pendingChange.effectiveFrom": maturedTime,
        },
        expect.objectContaining({
          $set: { planKey: "starter", effectiveFrom: now },
          $unset: { pendingChange: 1 },
        }),
        { new: true },
      );

      // Verifies cache invalidation and subscription flag reset
      expect(mockInvalidateEntitlementsCache).toHaveBeenCalledWith("acme-corp");
      expect(mockSubUpdateOne).toHaveBeenCalledWith(
        { tenantId: "acme-corp", status: "active" },
        expect.objectContaining({
          $set: { planKey: "starter", cancelAtPeriodEnd: false },
        }),
      );

      // Verifies audit event
      expect(mockAppendSubscriptionEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: "acme-corp",
          type: "downgraded",
        }),
      );
    });

    it("prevents double activation when concurrent workers attempt the same transition", async () => {
      const now = new Date("2026-11-01T00:00:00Z");
      mockEntFind.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          {
            tenantId: "acme-corp",
            planKey: "pro",
            pendingChange: {
              planKey: "starter",
              effectiveFrom: new Date("2026-10-31T00:00:00Z"),
            },
          },
        ]),
      });

      // Another worker won the race: conditional update returns null!
      mockEntFindOneAndUpdate.mockResolvedValueOnce(null);

      mockSubFind.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([]),
      });

      const result = await runScheduledBillingOperations(now);
      expect(result.processedDowngrades).toBe(0);
      expect(mockInvalidateEntitlementsCache).not.toHaveBeenCalled();
      expect(mockAppendSubscriptionEvent).not.toHaveBeenCalled();
    });

    it("expires past_due subscriptions whose grace period has ended", async () => {
      const now = new Date("2026-11-05T00:00:00Z");
      const graceEnd = new Date("2026-11-04T00:00:00Z");

      // No matured plan changes
      mockEntFind.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([]),
      });

      // Expired subscription found
      mockSubFind.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          {
            _id: "sub_past_due_1",
            tenantId: "acme-corp",
            planKey: "pro",
            status: "past_due",
            gracePeriodEndsAt: graceEnd,
          },
        ]),
      });

      // Conditional update succeeds
      mockSubFindOneAndUpdate.mockResolvedValueOnce({
        _id: "sub_past_due_1",
        status: "canceled",
      });

      const result = await runScheduledBillingOperations(now);
      expect(result.expiredSubscriptions).toBe(1);

      // Verifies downgrade to free tier
      expect(mockEntFindOneAndUpdate).toHaveBeenCalledWith(
        { tenantId: "acme-corp" },
        expect.objectContaining({
          $set: { planKey: PLAN_KEY.FREE, effectiveFrom: now },
        }),
      );

      expect(mockInvalidateEntitlementsCache).toHaveBeenCalledWith("acme-corp");
    });
  });

  describe("4. Global Admin Financial Analytics", () => {
    it("derives MRR, ARR, and distinguishes collected vs contracted revenue", async () => {
      // 2 Active subscriptions: 1 Monthly Pro (₹7,999/mo), 1 Yearly Growth (₹35,990/yr -> ₹2,999.17/mo)
      mockSubFind.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          {
            tenantId: "org-1",
            planKey: "pro",
            billingCycle: "monthly",
            amount: 7999,
            razorpaySubscriptionId: "sub_rzp_org1",
          },
          {
            tenantId: "org-2",
            planKey: "growth",
            billingCycle: "yearly",
            amount: 35990,
            razorpaySubscriptionId: "sub_rzp_org2",
          },
          // One-time order period (prorated upgrade charge): active, but not recurring revenue.
          {
            tenantId: "org-3",
            planKey: "pro",
            billingCycle: "monthly",
            amount: 4321,
          },
        ]),
      });

      // 0 Churned in period
      mockSubCountDocuments.mockResolvedValueOnce(0);

      // Aggregated collected revenue: ₹50,000 in actual cash captured
      mockPayAggregate.mockResolvedValueOnce([{ _id: null, total: 50000 }]);

      // Payment counts: 10 captured, 1 failed (90.91% success rate)
      mockPayCountDocuments
        .mockResolvedValueOnce(10) // captured
        .mockResolvedValueOnce(1) // failed
        .mockResolvedValueOnce(11); // total

      mockPayFind.mockReturnValueOnce({
        sort: vi.fn().mockReturnValue({
          skip: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      });

      const metrics = await getPlatformFinancialMetrics();

      // Expected MRR: 7999 + (35990 / 12 = 2999.17) = 10998.17
      expect(metrics.mrr).toBe(10998.17);
      expect(metrics.arr).toBe(Math.round(10998.17 * 12 * 100) / 100);
      expect(metrics.collectedRevenue).toBe(50000);
      expect(metrics.contractedAnnualValue).toBe(7999 * 12 + 35990);
      expect(metrics.activeSubscriptionsCount).toBe(3);
      expect(metrics.activeSubscriptionsByPlan.pro).toBe(2);
      expect(metrics.activeSubscriptionsByPlan.growth).toBe(1);
      expect(metrics.collectionSuccessRate).toBe(90.91);
    });

    it("applies tenant filter to financial analytics", async () => {
      mockSubFind.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([]),
      });
      mockSubCountDocuments.mockResolvedValueOnce(0);
      mockPayAggregate.mockResolvedValueOnce([]);
      mockPayCountDocuments.mockResolvedValue(0);
      mockPayFind.mockReturnValueOnce({
        sort: vi.fn().mockReturnValue({
          skip: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      });

      await getPlatformFinancialMetrics({ tenantId: "specific-tenant-123" });

      expect(mockSubFind).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: "specific-tenant-123" }),
      );
    });
  });
});
