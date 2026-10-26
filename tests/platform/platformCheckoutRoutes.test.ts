import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// ── Hoisted mocks ─────────────────────────────────────────────────────────────
const {
  mockAuth,
  mockRequireOrgAdmin,
  mockCreateCheckoutOrder,
  mockCompleteCheckoutPayment,
  mockSchedulePlanDowngrade,
  mockCancelScheduledPlanChange,
  mockResolveEntitlements,
  mockEntitlementFindOne,
  mockSubFindOne,
} = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockRequireOrgAdmin: vi.fn(),
  mockCreateCheckoutOrder: vi.fn(),
  mockCompleteCheckoutPayment: vi.fn(),
  mockSchedulePlanDowngrade: vi.fn(),
  mockCancelScheduledPlanChange: vi.fn(),
  mockResolveEntitlements: vi.fn(),
  mockEntitlementFindOne: vi.fn(),
  mockSubFindOne: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mockAuth }));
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
vi.mock("@/lib/org/rbac", () => ({ requireOrgAdmin: mockRequireOrgAdmin }));

vi.mock("@/lib/platform/billing/checkoutService", () => ({
  createCheckoutOrder: mockCreateCheckoutOrder,
  completeCheckoutPayment: mockCompleteCheckoutPayment,
  schedulePlanDowngrade: mockSchedulePlanDowngrade,
  cancelScheduledPlanChange: mockCancelScheduledPlanChange,
  CheckoutError: class CheckoutError extends Error {
    constructor(message: string, public statusCode: number = 400) {
      super(message);
    }
  },
}));

vi.mock("@/lib/platform/entitlements/resolve", () => ({
  resolveEntitlements: mockResolveEntitlements,
}));

vi.mock("@/models/platform/OrganizationEntitlement", () => ({
  default: {
    findOne: mockEntitlementFindOne,
  },
}));

vi.mock("@/models/platform/PlatformSubscription", () => ({
  PLATFORM_SUBSCRIPTION_STATUS: { ACTIVE: "active" },
  default: {
    findOne: mockSubFindOne,
  },
}));

function makeRequest(url: string, method: string = "GET", body?: object) {
  return new NextRequest(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
}

function adminSession(overrides: object = {}) {
  return {
    user: { id: "admin-1", tenantId: "acme-tenant", role: "admin", ...overrides },
  };
}

describe("Phase 3 — Checkout & Subscription API Routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue(adminSession());
    mockRequireOrgAdmin.mockReturnValue(undefined); // allow by default
  });

  describe("GET /api/platform/billing/subscription", () => {
    it("returns 401 when not authenticated", async () => {
      mockAuth.mockResolvedValueOnce(null);
      const { GET } = await import("@/app/api/platform/billing/subscription/route");
      const res = await GET(makeRequest("http://localhost/api/platform/billing/subscription"));
      expect(res.status).toBe(401);
    });

    it("returns 403 when session user is not an org admin", async () => {
      mockRequireOrgAdmin.mockImplementationOnce(() => {
        throw new Error("Forbidden");
      });
      const { GET } = await import("@/app/api/platform/billing/subscription/route");
      const res = await GET(makeRequest("http://localhost/api/platform/billing/subscription"));
      expect(res.status).toBe(403);
    });

    it("returns subscription details and plan catalog for authorized admin", async () => {
      mockResolveEntitlements.mockResolvedValueOnce({
        planKey: "starter",
        modules: ["admin", "hr", "inventory"],
        limits: { maxUsers: 5 },
      });
      mockEntitlementFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          tenantId: "acme-tenant",
          pendingChange: { planKey: "pro", effectiveFrom: new Date() },
        }),
      });
      mockSubFindOne.mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          tenantId: "acme-tenant",
          planKey: "starter",
          billingCycle: "monthly",
          amount: 999,
          currency: "INR",
          status: "active",
        }),
      });

      const { GET } = await import("@/app/api/platform/billing/subscription/route");
      const res = await GET(makeRequest("http://localhost/api/platform/billing/subscription"));
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success).toBe(true);
      expect(json.data.currentPlan).toBe("starter");
      expect(json.data.pendingChange.planKey).toBe("pro");
      expect(Array.isArray(json.data.catalog)).toBe(true);
    });
  });

  describe("POST /api/platform/billing/checkout/create-order", () => {
    it("returns 400 when planKey is invalid", async () => {
      const { POST } = await import("@/app/api/platform/billing/checkout/create-order/route");
      const res = await POST(
        makeRequest("http://localhost/api/platform/billing/checkout/create-order", "POST", {
          planKey: "invalid_key_xyz",
        }),
      );
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.message).toMatch(/Invalid or missing planKey/);
    });

    it("successfully creates checkout order with authoritative server data", async () => {
      mockCreateCheckoutOrder.mockResolvedValueOnce({
        order: { id: "order_rzp_mock_123" },
        pricing: { netAmount: 7999, amountPaise: 799900, currency: "INR", isProrated: false, unusedCredit: 0 },
        keyId: "rzp_test_key_123",
      });

      const { POST } = await import("@/app/api/platform/billing/checkout/create-order/route");
      const res = await POST(
        makeRequest("http://localhost/api/platform/billing/checkout/create-order", "POST", {
          planKey: "pro",
          billingCycle: "monthly",
        }),
      );
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success).toBe(true);
      expect(json.data.orderId).toBe("order_rzp_mock_123");
      expect(json.data.amount).toBe(7999);
      expect(mockCreateCheckoutOrder).toHaveBeenCalledWith({
        tenantId: "acme-tenant",
        targetPlanKey: "pro",
        billingCycle: "monthly",
      });
    });
  });

  describe("POST /api/platform/billing/checkout/verify-payment", () => {
    it("returns 400 when payment details are missing", async () => {
      const { POST } = await import("@/app/api/platform/billing/checkout/verify-payment/route");
      const res = await POST(
        makeRequest("http://localhost/api/platform/billing/checkout/verify-payment", "POST", {
          planKey: "pro",
        }),
      );
      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.message).toMatch(/Missing or invalid razorpayPaymentId/);
    });

    it("completes checkout payment and activates upgrade", async () => {
      mockCompleteCheckoutPayment.mockResolvedValueOnce({
        success: true,
        planKey: "pro",
        paymentId: "pay_123",
        subscriptionId: "sub_123",
      });

      const { POST } = await import("@/app/api/platform/billing/checkout/verify-payment/route");
      const res = await POST(
        makeRequest("http://localhost/api/platform/billing/checkout/verify-payment", "POST", {
          razorpayPaymentId: "pay_123",
          razorpayOrderId: "order_123",
          razorpaySignature: "sig_123",
          planKey: "pro",
          billingCycle: "monthly",
        }),
      );
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success).toBe(true);
      expect(json.data.planKey).toBe("pro");
      expect(mockCompleteCheckoutPayment).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: "acme-tenant",
          targetPlanKey: "pro",
          razorpayPaymentId: "pay_123",
          razorpayOrderId: "order_123",
          razorpaySignature: "sig_123",
        }),
      );
    });
  });

  describe("POST /api/platform/billing/subscription/schedule-downgrade", () => {
    it("schedules downgrade for period end", async () => {
      const effectiveDate = new Date("2026-11-30T00:00:00Z");
      mockSchedulePlanDowngrade.mockResolvedValueOnce({
        success: true,
        targetPlanKey: "starter",
        effectiveFrom: effectiveDate,
      });

      const { POST } = await import("@/app/api/platform/billing/subscription/schedule-downgrade/route");
      const res = await POST(
        makeRequest("http://localhost/api/platform/billing/subscription/schedule-downgrade", "POST", {
          targetPlanKey: "starter",
        }),
      );
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success).toBe(true);
      expect(json.data.targetPlanKey).toBe("starter");
      expect(mockSchedulePlanDowngrade).toHaveBeenCalledWith({
        tenantId: "acme-tenant",
        targetPlanKey: "starter",
      });
    });
  });

  describe("POST /api/platform/billing/subscription/cancel-pending-change", () => {
    it("cancels pending plan change", async () => {
      mockCancelScheduledPlanChange.mockResolvedValueOnce({ success: true });

      const { POST } = await import("@/app/api/platform/billing/subscription/cancel-pending-change/route");
      const res = await POST(
        makeRequest("http://localhost/api/platform/billing/subscription/cancel-pending-change", "POST"),
      );
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success).toBe(true);
      expect(mockCancelScheduledPlanChange).toHaveBeenCalledWith("acme-tenant");
    });
  });
});
