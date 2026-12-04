import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  ADMIN_ROLE,
  AI_AT_LIMIT_BEHAVIOR,
  ORGANIZATION_STATUS,
  ORGANIZATION_TIER,
  PLAN_KEY,
  SUBSCRIPTION_STATUS,
  SUPPORT_LEVEL,
} from "@/lib/constants/statuses";

const {
  mockOrgFindOne,
  mockPlanFindOne,
  mockPlanFind,
  mockEntFindOne,
  mockEntFind,
  mockEntFindOneAndUpdate,
  mockAiLimitFindOne,
  mockAiLimitFindOneAndUpdate,
  mockAiOverageFindOne,
  mockAiOverageFindOneAndUpdate,
  mockEmitAudit,
  mockEmitAlert,
  mockCheckLargeDowngrade,
  mockAppendSubscriptionEvent,
  mockRequireCapability,
} = vi.hoisted(() => ({
  mockOrgFindOne: vi.fn(),
  mockPlanFindOne: vi.fn(),
  mockPlanFind: vi.fn(),
  mockEntFindOne: vi.fn(),
  mockEntFind: vi.fn(),
  mockEntFindOneAndUpdate: vi.fn(),
  mockAiLimitFindOne: vi.fn(),
  mockAiLimitFindOneAndUpdate: vi.fn(),
  mockAiOverageFindOne: vi.fn(),
  mockAiOverageFindOneAndUpdate: vi.fn(),
  mockEmitAudit: vi.fn().mockResolvedValue(undefined),
  mockEmitAlert: vi.fn().mockResolvedValue(undefined),
  mockCheckLargeDowngrade: vi.fn().mockResolvedValue(undefined),
  mockAppendSubscriptionEvent: vi.fn().mockResolvedValue(undefined),
  mockRequireCapability: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/platform/auth/adminRbac", () => ({
  requireCapability: mockRequireCapability,
  AdminForbiddenError: class AdminForbiddenError extends Error {},
}));
vi.mock("@/lib/platform/audit/emit", () => ({ emitPlatformAuditEvent: mockEmitAudit }));
vi.mock("@/lib/platform/alerts/emit", () => ({ emitPlatformAlert: mockEmitAlert }));
vi.mock("@/lib/platform/alerts/conditions", () => ({
  checkLargeDowngrade: mockCheckLargeDowngrade,
}));
vi.mock("@/lib/billing/appendSubscriptionEvent", () => ({
  appendSubscriptionEvent: mockAppendSubscriptionEvent,
}));
vi.mock("@/lib/platform/billing/planPricing", () => ({
  assertRazorpayPlanMatchesPrice: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/models/admin/Organization", () => ({
  default: { findOne: mockOrgFindOne, countDocuments: vi.fn().mockResolvedValue(0) },
}));
vi.mock("@/models/platform/Plan", () => ({
  default: { findOne: mockPlanFindOne, find: mockPlanFind },
}));
vi.mock("@/models/platform/OrganizationEntitlement", () => ({
  default: {
    findOne: mockEntFindOne,
    find: mockEntFind,
    findOneAndUpdate: mockEntFindOneAndUpdate,
    updateOne: vi.fn(() => ({ exec: vi.fn().mockResolvedValue(undefined) })),
  },
}));
vi.mock("@/models/platform/AiLimit", () => ({
  default: {
    findOne: mockAiLimitFindOne,
    findOneAndUpdate: mockAiLimitFindOneAndUpdate,
  },
}));
vi.mock("@/models/platform/AiOverageConfig", () => ({
  default: {
    findOne: mockAiOverageFindOne,
    findOneAndUpdate: mockAiOverageFindOneAndUpdate,
  },
}));

describe("Phase 3: Entitlements, AI Limits & Org Status Fixes", () => {
  const actor = {
    id: "admin-1",
    email: "a@b.com",
    name: "Super",
    role: ADMIN_ROLE.GLOBAL_SUPER_ADMIN,
    sessionId: "sess-1",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockRequireCapability.mockResolvedValue(undefined);
    mockAiLimitFindOne.mockReturnValue({ lean: vi.fn().mockResolvedValue(null) });
    mockAiLimitFindOneAndUpdate.mockReturnValue({ lean: vi.fn().mockResolvedValue({ atLimitBehavior: "THROTTLE" }) });
    mockAiOverageFindOne.mockReturnValue({ lean: vi.fn().mockResolvedValue(null) });
    mockAiOverageFindOneAndUpdate.mockReturnValue({ lean: vi.fn().mockResolvedValue({ enabled: true }) });
  });

  it("setAiLimit normalizes lowercase atLimitBehavior and rejects invalid values/negative limits", async () => {
    const { setAiLimit, setAiOverageConfig, ManageAiLimitError } = await import("@/lib/platform/ai/manageLimits");

    await setAiLimit(actor, "acme", { atLimitBehavior: "throttle" as any, maxRequestsPerMonth: 500 }, "enable throttle");
    expect(mockAiLimitFindOneAndUpdate).toHaveBeenCalledWith(
      { tenantId: "acme" },
      expect.objectContaining({ $set: { maxRequestsPerMonth: 500, atLimitBehavior: AI_AT_LIMIT_BEHAVIOR.THROTTLE } }),
      expect.objectContaining({ runValidators: true }),
    );

    await expect(setAiLimit(actor, "acme", { atLimitBehavior: "bogus" as any }, "bad")).rejects.toThrow(ManageAiLimitError);
    await expect(setAiLimit(actor, "acme", { monthlyCreditsUsd: -10 }, "neg")).rejects.toThrow(ManageAiLimitError);
    await expect(
      setAiOverageConfig(actor, "acme", { softLimitUsd: 500, hardLimitUsd: 100 }, "bad range"),
    ).rejects.toThrow(ManageAiLimitError);
  });

  it("resolveAtLimitDecision handles legacy lowercase DB rows without failing open", async () => {
    const { resolveAtLimitDecision } = await import("@/lib/platform/ai/limitBehavior");

    mockAiLimitFindOne.mockReturnValueOnce({ lean: vi.fn().mockResolvedValue({ atLimitBehavior: "throttle" }) });
    const throttle = await resolveAtLimitDecision("acme");
    expect(throttle).toEqual({ action: "allow", behavior: AI_AT_LIMIT_BEHAVIOR.THROTTLE, delayMs: 2000 });

    mockAiLimitFindOne.mockReturnValueOnce({ lean: vi.fn().mockResolvedValue({ atLimitBehavior: "allow_with_overage" }) });
    const overage = await resolveAtLimitDecision("acme");
    expect(overage).toEqual({ action: "allow", behavior: AI_AT_LIMIT_BEHAVIOR.ALLOW_WITH_OVERAGE, delayMs: undefined });
    expect(mockEmitAudit).toHaveBeenCalled();
  });

  it("resolveEntitlements strips modules/featureFlags from limits and drops overrides when paidAccessEndsAt expired", async () => {
    const { resolveEntitlements, resolveEntitlementsBatch, invalidateEntitlementsCache } = await import(
      "@/lib/platform/entitlements/resolve"
    );
    invalidateEntitlementsCache();

    const freeFeatures = {
      modules: ["admin"],
      maxUsers: 2,
      maxCompanies: 1,
      storageGb: 1,
      apiRequestsPerMonth: 0,
      aiCreditsPerMonth: 500,
      aiRequestsPerMonth: 20,
      automationRunsPerMonth: 0,
      documentLimitPerMonth: 10,
      supportLevel: SUPPORT_LEVEL.COMMUNITY,
      featureFlags: {},
    };

    // Active paid org with module + flag + maxUsers override: limits must NOT contain modules/featureFlags
    mockEntFindOne.mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        tenantId: "paid-co",
        planKey: PLAN_KEY.PRO,
        paidAccessEndsAt: new Date(Date.now() + 86_400_000),
        overrides: { modules: ["admin", "finance"], featureFlags: { beta: true }, maxUsers: 200 },
      }),
    });
    mockPlanFindOne.mockReturnValueOnce({ lean: vi.fn().mockResolvedValue({ key: PLAN_KEY.PRO, features: { ...freeFeatures, maxUsers: 25 } }) });

    const active = await resolveEntitlements("paid-co");
    expect(active.limits.maxUsers).toBe(200);
    expect((active.limits as any).modules).toBeUndefined();
    expect((active.limits as any).featureFlags).toBeUndefined();

    // Expired paid org falls back to FREE and ignores old overrides
    mockEntFindOne.mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue({
        tenantId: "expired-co",
        planKey: PLAN_KEY.ENTERPRISE,
        paidAccessEndsAt: new Date(Date.now() - 86_400_000),
        overrides: { modules: ["admin", "finance", "manufacturing"], maxUsers: 999 },
      }),
    });
    mockPlanFindOne.mockReturnValueOnce({ lean: vi.fn().mockResolvedValue({ key: PLAN_KEY.FREE, features: freeFeatures }) });

    const expired = await resolveEntitlements("expired-co");
    expect(expired.planKey).toBe(PLAN_KEY.FREE);
    expect(expired.modules).toEqual(["admin"]);
    expect(expired.limits.maxUsers).toBe(2);

    // Same guarantee in resolveEntitlementsBatch
    mockEntFind.mockReturnValueOnce({
      lean: vi.fn().mockResolvedValue([
        {
          tenantId: "expired-batch",
          planKey: PLAN_KEY.ENTERPRISE,
          paidAccessEndsAt: new Date(Date.now() - 60_000),
          overrides: { modules: ["admin", "finance"], maxUsers: 500 },
        },
      ]),
    });
    mockPlanFind.mockReturnValueOnce({ lean: vi.fn().mockResolvedValue([{ key: PLAN_KEY.FREE, features: freeFeatures }]) });
    const batch = await resolveEntitlementsBatch(["expired-batch"]);
    expect(batch.get("expired-batch")?.planKey).toBe(PLAN_KEY.FREE);
    expect(batch.get("expired-batch")?.modules).toEqual(["admin"]);
    expect(batch.get("expired-batch")?.limits.maxUsers).toBe(2);
  });

  it("setEntitlementOverride and updatePlan reject invalid fields/expired overrides and avoid subdoc internal spreads", async () => {
    const { setEntitlementOverride, SetOverrideError } = await import("@/lib/platform/entitlements/setOverride");
    const { updatePlan, ManagePlanError } = await import("@/lib/platform/entitlements/managePlan");

    mockEntFindOne.mockResolvedValueOnce({
      tenantId: "exp-co",
      planKey: PLAN_KEY.PRO,
      paidAccessEndsAt: new Date(Date.now() - 10_000),
      overrides: {},
    });
    await expect(
      setEntitlementOverride(actor, "exp-co", { maxUsers: 50 }, "expired check"),
    ).rejects.toThrow(SetOverrideError);

    mockEntFindOne.mockResolvedValueOnce({ tenantId: "ok-co", planKey: PLAN_KEY.PRO, overrides: {}, save: vi.fn() });
    await expect(
      setEntitlementOverride(actor, "ok-co", { maxUsers: -5 }, "negative seats"),
    ).rejects.toThrow(SetOverrideError);

    const savePlan = vi.fn().mockResolvedValue(undefined);
    const plainFeatures = {
      modules: ["admin"],
      maxUsers: 5,
      maxCompanies: 1,
      storageGb: 5,
      apiRequestsPerMonth: 100,
      aiCreditsPerMonth: 100,
      aiRequestsPerMonth: 100,
      automationRunsPerMonth: 10,
      documentLimitPerMonth: 100,
      supportLevel: SUPPORT_LEVEL.EMAIL,
      featureFlags: { a: true },
    };
    const fakeSubdoc = Object.assign(Object.create({ $__internal: true }), plainFeatures);
    const planDocRef: any = {
      key: PLAN_KEY.STARTER,
      priceMonthly: 999,
      priceYearly: 9990,
      razorpayPlanIds: {},
      features: fakeSubdoc,
      toObject: () => ({
        key: PLAN_KEY.STARTER,
        priceMonthly: 999,
        priceYearly: 9990,
        razorpayPlanIds: {},
        features: { ...plainFeatures },
      }),
      save: savePlan,
    };
    mockPlanFindOne.mockResolvedValueOnce(planDocRef);
    await updatePlan(actor, PLAN_KEY.STARTER, { features: { maxUsers: 15, featureFlags: { b: false } } }, "bump seats");
    expect(planDocRef.features.maxUsers).toBe(15);
    expect(planDocRef.features.featureFlags).toEqual({ a: true, b: false });
    expect((planDocRef.features as any).$__internal).toBeUndefined();
    expect(savePlan).toHaveBeenCalled();

    mockPlanFindOne.mockResolvedValueOnce({
      key: PLAN_KEY.STARTER,
      priceMonthly: 999,
      priceYearly: 9990,
      toObject: () => ({ key: PLAN_KEY.STARTER, priceMonthly: 999, priceYearly: 9990, razorpayPlanIds: {}, features: { ...plainFeatures } }),
    });
    await expect(updatePlan(actor, PLAN_KEY.STARTER, { name: "  " }, "empty name")).rejects.toThrow(ManagePlanError);
  });

  it("assignPlan validates inputs, enforces pendingChange atomic race guard, and syncs Organization.tier", async () => {
    const { assignPlan, AssignPlanError } = await import("@/lib/platform/entitlements/assignPlan");

    await expect(assignPlan(actor, "acme", "invalid" as any, "immediately", "bad")).rejects.toThrow(AssignPlanError);
    await expect(assignPlan(actor, "acme", PLAN_KEY.PRO, "tomorrow" as any, "bad")).rejects.toThrow(AssignPlanError);

    const orgSave = vi.fn().mockResolvedValue(undefined);
    let dirty = false;
    const orgDoc: any = {
      subdomain: "acme",
      tier: ORGANIZATION_TIER.STARTER,
      planAssignmentPending: false,
      save: orgSave,
      isModified: () => dirty,
    };
    Object.defineProperty(orgDoc, "tier", {
      get: () => ORGANIZATION_TIER.STARTER,
      set: (v: string) => {
        orgDoc._newTier = v;
        dirty = true;
      },
    });
    mockOrgFindOne.mockResolvedValueOnce(orgDoc);
    mockPlanFindOne.mockResolvedValueOnce({ key: PLAN_KEY.ENTERPRISE, active: true });
    mockEntFindOne.mockResolvedValueOnce(null);
    mockEntFindOneAndUpdate.mockResolvedValueOnce({ planKey: PLAN_KEY.ENTERPRISE });

    await assignPlan(actor, "acme", PLAN_KEY.ENTERPRISE, "immediately", "upgrade");
    expect(orgDoc._newTier).toBe(ORGANIZATION_TIER.ENTERPRISE);
    expect(orgSave).toHaveBeenCalled();

    // Duplicate-key race when scheduling next_billing_cycle surfaces clean 409 AssignPlanError
    mockOrgFindOne.mockResolvedValueOnce({ subdomain: "acme", tier: ORGANIZATION_TIER.STARTER });
    mockPlanFindOne.mockResolvedValueOnce({ key: PLAN_KEY.PRO, active: true });
    mockEntFindOne.mockResolvedValueOnce({ tenantId: "acme", planKey: PLAN_KEY.ENTERPRISE, pendingChange: undefined });
    mockEntFindOneAndUpdate.mockRejectedValueOnce(Object.assign(new Error("E11000"), { code: 11000 }));
    await expect(
      assignPlan(actor, "acme", PLAN_KEY.PRO, "next_billing_cycle", "race conflict"),
    ).rejects.toThrow(AssignPlanError);
  });

  it("changeOrganizationStatus blocks login and sets subscriptionStatus=cancelled on CANCELLED, and restores active on reactivation", async () => {
    const { changeOrganizationStatus } = await import("@/lib/platform/organizations/statusTransition");
    const saveMock = vi.fn().mockResolvedValue(undefined);
    const orgDoc: any = {
      _id: "org-1",
      name: "Acme",
      subdomain: "acme",
      tier: ORGANIZATION_TIER.STARTER,
      status: ORGANIZATION_STATUS.ACTIVE,
      isActive: true,
      subscriptionStatus: SUBSCRIPTION_STATUS.ACTIVE,
      save: saveMock,
    };
    mockOrgFindOne.mockResolvedValueOnce(orgDoc);

    await changeOrganizationStatus(actor, "acme", ORGANIZATION_STATUS.CANCELLED, "customer churned");
    expect(orgDoc.status).toBe(ORGANIZATION_STATUS.CANCELLED);
    expect(orgDoc.isActive).toBe(false);
    expect(orgDoc.subscriptionStatus).toBe(SUBSCRIPTION_STATUS.CANCELLED);
    expect(saveMock).toHaveBeenCalledTimes(1);

    // Suspended -> Active restores both isActive and subscriptionStatus
    orgDoc.status = ORGANIZATION_STATUS.SUSPENDED;
    orgDoc.isActive = false;
    orgDoc.subscriptionStatus = SUBSCRIPTION_STATUS.SUSPENDED;
    mockOrgFindOne.mockResolvedValueOnce(orgDoc);

    await changeOrganizationStatus(actor, "acme", ORGANIZATION_STATUS.ACTIVE, "paid overdue balance");
    expect(orgDoc.status).toBe(ORGANIZATION_STATUS.ACTIVE);
    expect(orgDoc.isActive).toBe(true);
    expect(orgDoc.subscriptionStatus).toBe(SUBSCRIPTION_STATUS.ACTIVE);
  });
});