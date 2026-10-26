import { describe, it, expect, vi, beforeEach } from "vitest";
import { __setMockRazorpayPlans, type RazorpayPlanRecord } from "@/lib/platform/billing/razorpayClient";

const { store, mockAudit } = vi.hoisted(() => ({
  store: { doc: null as Record<string, any> | null, saved: null as Record<string, any> | null },
  mockAudit: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ default: vi.fn() }));
vi.mock("@/lib/platform/auth/adminRbac", () => ({ requireCapability: vi.fn() }));
vi.mock("@/lib/platform/audit/emit", () => ({ emitPlatformAuditEvent: mockAudit }));
vi.mock("@/lib/platform/entitlements/resolve", () => ({
  invalidateEntitlementsCache: vi.fn(),
  getLegacyTierForPlanKey: vi.fn(),
}));
vi.mock("@/models/platform/Plan", () => ({
  default: {
    findOne: () => {
      if (!store.doc) return Object.assign(Promise.resolve(null), { select: () => ({ lean: async () => null }) });
      const doc = {
        ...store.doc,
        toObject: () => structuredClone(store.doc),
        save: async function () {
          store.saved = { ...this };
        },
      };
      return Object.assign(Promise.resolve(doc), { select: () => ({ lean: async () => store.doc }) });
    },
  },
}));

import { updatePlan } from "@/lib/platform/entitlements/managePlan";
import { getApprovedPlanPrice } from "@/lib/platform/billing/planPricing";

const actor = { id: "admin-1", role: "global_admin", sessionId: "s" } as never;
const features = { modules: [], maxUsers: 50 } as never;
const rzpPlan = (id: string, amount: number, period: "monthly" | "yearly" = "monthly"): RazorpayPlanRecord => ({
  id,
  entity: "plan",
  period,
  interval: 1,
  item: { amount, currency: "INR" },
});

beforeEach(() => {
  mockAudit.mockClear();
  store.saved = null;
  store.doc = { key: "pro", name: "Pro", priceMonthly: 7999, priceYearly: 79990, active: true, features };
  __setMockRazorpayPlans([rzpPlan("plan_pro_7999", 799900), rzpPlan("plan_pro_8999", 899900), rzpPlan("plan_pro_y", 7999000, "yearly")]);
  delete process.env.RAZORPAY_PLAN_ID_PRO_MONTHLY;
});

describe("updatePlan price changes", () => {
  it("allows a price change on a cycle without AutoPay, audited with who, why and effective date", async () => {
    await updatePlan(actor, "pro" as never, { priceMonthly: 8999 }, "annual price review");

    expect(store.saved?.priceMonthly).toBe(8999);
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        actor,
        eventType: "plan_updated",
        oldValue: expect.objectContaining({ priceMonthly: 7999 }),
        newValue: expect.objectContaining({ priceMonthly: 8999 }),
        metadata: expect.objectContaining({ reason: "annual price review", effectiveFrom: expect.any(String) }),
      }),
    );
  });

  it("refuses to change an AutoPay-enabled price without a new Razorpay plan", async () => {
    store.doc!.razorpayPlanIds = { monthly: "plan_pro_7999" };
    await expect(updatePlan(actor, "pro" as never, { priceMonthly: 8999 }, "raise")).rejects.toThrow(/requires a new Razorpay plan/);
    expect(store.saved).toBeNull();
  });

  it("refuses a Razorpay plan that would charge a different amount than the price", async () => {
    store.doc!.razorpayPlanIds = { monthly: "plan_pro_7999" };
    await expect(
      updatePlan(actor, "pro" as never, { priceMonthly: 9999, razorpayPlanIds: { monthly: "plan_pro_8999" } }, "raise"),
    ).rejects.toThrow(/charges 8999 INR, not ₹9999/);
    await expect(
      updatePlan(actor, "pro" as never, { razorpayPlanIds: { yearly: "plan_pro_7999" } }, "wrong period"),
    ).rejects.toThrow(/not yearly/);
    expect(store.saved).toBeNull();
  });

  it("accepts a price change together with a new Razorpay plan at exactly that price", async () => {
    store.doc!.razorpayPlanIds = { monthly: "plan_pro_7999" };
    await updatePlan(actor, "pro" as never, { priceMonthly: 8999, razorpayPlanIds: { monthly: "plan_pro_8999" } }, "raise");
    expect(store.saved?.priceMonthly).toBe(8999);
    expect(store.saved?.razorpayPlanIds).toMatchObject({ monthly: "plan_pro_8999" });
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        oldValue: expect.objectContaining({ razorpayPlanIds: { monthly: "plan_pro_7999" } }),
        newValue: expect.objectContaining({ razorpayPlanIds: expect.objectContaining({ monthly: "plan_pro_8999" }) }),
      }),
    );
  });

  it("unchanged prices re-sent by the edit form do not trip the AutoPay guard", async () => {
    store.doc!.razorpayPlanIds = { monthly: "plan_pro_7999" };
    await updatePlan(actor, "pro" as never, { priceMonthly: 7999, priceYearly: 79990, name: "Pro+" }, "rename");
    expect(store.saved?.name).toBe("Pro+");
  });
});

describe("getApprovedPlanPrice", () => {
  it("uses the Plan document price and its stored Razorpay plan", async () => {
    store.doc = { ...store.doc, priceMonthly: 8999, razorpayPlanIds: { monthly: "plan_pro_8999" } };
    expect(await getApprovedPlanPrice("pro", "monthly")).toEqual({ price: 8999, razorpayPlanId: "plan_pro_8999", source: "plan" });
  });

  it("only trusts a catalogue-priced env plan ID while the price still equals the catalogue", async () => {
    process.env.RAZORPAY_PLAN_ID_PRO_MONTHLY = "plan_env_7999";
    expect((await getApprovedPlanPrice("pro", "monthly")).razorpayPlanId).toBe("plan_env_7999");
    store.doc = { ...store.doc, priceMonthly: 8999 };
    expect((await getApprovedPlanPrice("pro", "monthly")).razorpayPlanId).toBeNull();
  });

  it("falls back to the catalogue when no Plan document exists", async () => {
    store.doc = null;
    expect(await getApprovedPlanPrice("pro", "monthly")).toMatchObject({ price: 7999, source: "catalogue" });
  });
});
