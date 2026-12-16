import { describe, it, expect, vi, beforeEach } from "vitest";
import { PLAN_KEY, ORGANIZATION_TIER, SUPPORT_LEVEL, ADMIN_ROLE, ADMIN_CAPABILITY } from "@/lib/constants/statuses";
import { AdminActor } from "@/lib/platform/auth/types";
import { AssignPlanError } from "@/lib/platform/entitlements/assignPlan";

// ── Hoisted mocks ─────────────────────────────────────────────────────────────
const {
  mockOrgFindOne,
  mockPlanFindOne,
  mockPlanFind,
  mockEntitlementFindOne,
  mockEntitlementFindOneAndUpdate,
  mockEntitlementUpdateOne,
  mockEntitlementFind,
  mockAuditLogCreate,
  mockSubscriptionEventCreate,
  mockSubscriptionEventFindOne,
  mockAlertCreate,
} = vi.hoisted(() => ({
  mockOrgFindOne: vi.fn(),
  mockPlanFindOne: vi.fn(),
  mockPlanFind: vi.fn(),
  mockEntitlementFindOne: vi.fn(),
  mockEntitlementFindOneAndUpdate: vi.fn(),
  mockEntitlementUpdateOne: vi.fn(),
  mockEntitlementFind: vi.fn(),
  mockAuditLogCreate: vi.fn(),
  mockSubscriptionEventCreate: vi.fn(),
  mockSubscriptionEventFindOne: vi.fn(),
  mockAlertCreate: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(undefined) }));

vi.mock("@/models/admin/Organization", () => ({
  default: {
    findOne: mockOrgFindOne,
  },
}));

vi.mock("@/models/platform/Plan", () => {
  const Plan = {
    findOne: mockPlanFindOne,
    find: mockPlanFind,
  };
  return { default: Plan };
});

vi.mock("@/models/platform/OrganizationEntitlement", () => {
  const OrganizationEntitlement = {
    findOne: mockEntitlementFindOne,
    findOneAndUpdate: mockEntitlementFindOneAndUpdate,
    updateOne: mockEntitlementUpdateOne,
    find: mockEntitlementFind,
  };
  return { default: OrganizationEntitlement };
});

vi.mock("@/models/platform/PlatformAuditLog", () => ({
  default: {
    create: mockAuditLogCreate,
    countDocuments: vi.fn().mockResolvedValue(0),
  },
}));

vi.mock("@/models/admin/SubscriptionEvent", () => ({
  default: {
    create: mockSubscriptionEventCreate,
    findOne: mockSubscriptionEventFindOne,
  },
}));

vi.mock("@/models/platform/PlatformAlert", () => ({
  default: {
    create: mockAlertCreate,
  },
}));

vi.mock("@/models/platform/PlatformWebhookConfig", () => ({
  default: {
    exists: vi.fn().mockResolvedValue(false),
    findOne: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue(null) }),
  },
}));

vi.mock("@/models/platform/AdminRole", () => ({
  default: {
    findOne: vi.fn().mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        role: ADMIN_ROLE.GLOBAL_ADMIN,
        capabilities: [ADMIN_CAPABILITY.ASSIGN_PLAN],
      }),
    }),
  },
}));

vi.mock("@/models/platform/PlatformAlertConfig", () => ({
  default: {
    findOne: vi.fn().mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        largeDowngradeTierDrop: 2,
      }),
    }),
  },
}));

// ── Test fixtures ─────────────────────────────────────────────────────────────
function makeActor(): AdminActor {
  return {
    id: "admin-actor-1",
    email: "admin@aupulens.com",
    name: "Platform Admin",
    role: ADMIN_ROLE.GLOBAL_ADMIN,
    sessionId: "session-1",
    ip: "127.0.0.1",
    userAgent: "vitest-test-agent",
  };
}

const STARTER_FEATURES = {
  modules: ["admin", "finance"],
  maxUsers: 5,
  maxCompanies: 1,
  storageGb: 5,
  apiRequestsPerMonth: 1000,
  aiCreditsPerMonth: 100,
  aiCreditsPerSession: 20,
  aiCreditsPerWeek: 100,
  aiRequestsPerMonth: 100,
  automationRunsPerMonth: 20,
  documentLimitPerMonth: 100,
  supportLevel: SUPPORT_LEVEL.EMAIL,
  featureFlags: {},
};

const PRO_FEATURES = {
  ...STARTER_FEATURES,
  modules: ["admin", "finance", "sales", "hr"],
  maxUsers: 50,
};

describe("Entitlement Scheduling & Regression Suite (Task 1.1)", () => {
  let assignPlan: typeof import("@/lib/platform/entitlements/assignPlan").assignPlan;
  let resolveEntitlements: typeof import("@/lib/platform/entitlements/resolve").resolveEntitlements;
  let invalidateEntitlementsCache: typeof import("@/lib/platform/entitlements/resolve").invalidateEntitlementsCache;

  beforeEach(async () => {
    vi.clearAllMocks();

    mockEntitlementUpdateOne.mockReturnValue({
      exec: vi.fn().mockResolvedValue({ acknowledged: true, modifiedCount: 1 }),
    });

    const assignPlanMod = await import("@/lib/platform/entitlements/assignPlan");
    const resolveMod = await import("@/lib/platform/entitlements/resolve");

    assignPlan = assignPlanMod.assignPlan;
    resolveEntitlements = resolveMod.resolveEntitlements;
    invalidateEntitlementsCache = resolveMod.invalidateEntitlementsCache;

    invalidateEntitlementsCache();

    // Default mock setup for Plan
    mockPlanFindOne.mockImplementation((query: { key: string }) => ({
      lean: vi.fn().mockResolvedValue(
        query.key === PLAN_KEY.PRO
          ? { key: PLAN_KEY.PRO, features: PRO_FEATURES }
          : { key: PLAN_KEY.STARTER, features: STARTER_FEATURES },
      ),
    }));
  });

  it("1. Immediate plan assignment: updates planKey immediately and unsets pendingChange and overrides", async () => {
    const actor = makeActor();
    mockOrgFindOne.mockResolvedValue({ subdomain: "org-immediate", tier: ORGANIZATION_TIER.STARTER });
    mockPlanFindOne.mockResolvedValue({ key: PLAN_KEY.PRO, active: true });
    mockEntitlementFindOne.mockResolvedValue({ tenantId: "org-immediate", planKey: PLAN_KEY.STARTER });

    await assignPlan(actor, "org-immediate", PLAN_KEY.PRO, "immediately", "immediate upgrade request");

    expect(mockEntitlementFindOneAndUpdate).toHaveBeenCalledWith(
      { tenantId: "org-immediate" },
      expect.objectContaining({
        $set: expect.objectContaining({
          planKey: PLAN_KEY.PRO,
        }),
        $unset: {
          pendingChange: "",
          paidAccessEndsAt: "",
          overrides: "",
        },
      }),
      { upsert: true },
    );

    expect(mockSubscriptionEventCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "org-immediate",
        type: "plan_assigned",
        meta: expect.objectContaining({
          fromPlanKey: PLAN_KEY.STARTER,
          toPlanKey: PLAN_KEY.PRO,
          effective: "immediately",
          reason: "immediate upgrade request",
        }),
      }),
    );
  });

  it("2. Future plan assignment: preserves current planKey in document and stores scheduled plan in pendingChange", async () => {
    const actor = makeActor();
    mockOrgFindOne.mockResolvedValue({ subdomain: "org-future", tier: ORGANIZATION_TIER.PROFESSIONAL });
    mockPlanFindOne.mockResolvedValue({ key: PLAN_KEY.STARTER, active: true });
    mockEntitlementFindOne.mockResolvedValue({
      tenantId: "org-future",
      planKey: PLAN_KEY.PRO,
      effectiveFrom: new Date("2026-01-01"),
    });

    await assignPlan(actor, "org-future", PLAN_KEY.STARTER, "next_billing_cycle", "scheduled downgrade to starter");

    expect(mockEntitlementFindOneAndUpdate).toHaveBeenCalledWith(
      { tenantId: "org-future" },
      expect.objectContaining({
        $setOnInsert: expect.objectContaining({
          planKey: PLAN_KEY.PRO,
        }),
        $set: expect.objectContaining({
          pendingChange: expect.objectContaining({
            planKey: PLAN_KEY.STARTER,
          }),
        }),
      }),
      { upsert: true },
    );
  });

  it("3. Pending plan change does NOT activate before its effective date", async () => {
    const tenDaysFromNow = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
    mockEntitlementFindOne.mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        tenantId: "org-not-yet",
        planKey: PLAN_KEY.PRO,
        effectiveFrom: new Date("2026-01-01"),
        pendingChange: {
          planKey: PLAN_KEY.STARTER,
          effectiveFrom: tenDaysFromNow,
        },
      }),
    });

    const result = await resolveEntitlements("org-not-yet");

    // Must still resolve PRO, not the pending STARTER plan
    expect(result.planKey).toBe(PLAN_KEY.PRO);
    expect(result.modules).toEqual(PRO_FEATURES.modules);
    expect(result.limits.maxUsers).toBe(50);
    expect(result.source).toBe("assigned");
    expect(mockEntitlementUpdateOne).not.toHaveBeenCalled();
  });

  it("4. Pending plan change activates at the correct effective date", async () => {
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    mockEntitlementFindOne.mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        tenantId: "org-effective",
        planKey: PLAN_KEY.PRO,
        effectiveFrom: new Date("2026-01-01"),
        pendingChange: {
          planKey: PLAN_KEY.STARTER,
          effectiveFrom: yesterday,
        },
      }),
    });

    const result = await resolveEntitlements("org-effective");

    // Must promote to STARTER because Date.now() >= effectiveFrom
    expect(result.planKey).toBe(PLAN_KEY.STARTER);
    expect(result.modules).toEqual(STARTER_FEATURES.modules);
    expect(result.limits.maxUsers).toBe(5);
    expect(result.source).toBe("assigned");

    // Opportunistic promotion in DB must be triggered with exact composite filter (planKey AND effectiveFrom)
    expect(mockEntitlementUpdateOne).toHaveBeenCalledWith(
      {
        tenantId: "org-effective",
        "pendingChange.planKey": PLAN_KEY.STARTER,
        "pendingChange.effectiveFrom": yesterday,
      },
      expect.objectContaining({
        $set: expect.objectContaining({
          planKey: PLAN_KEY.STARTER,
        }),
        $unset: { pendingChange: "" },
      }),
    );
  });

  it("5. Legacy tier fallback: resolves Organization.tier when no entitlement record exists", async () => {
    mockEntitlementFindOne.mockReturnValue({
      lean: vi.fn().mockResolvedValue(null),
    });
    mockOrgFindOne.mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        subdomain: "legacy-org",
        tier: ORGANIZATION_TIER.PROFESSIONAL,
      }),
    });

    const result = await resolveEntitlements("legacy-org");

    expect(result.planKey).toBe(PLAN_KEY.PRO);
    expect(result.source).toBe("tier_fallback");
  });

  it("6. Entitlement cache invalidation: purge cached result and re-fetch from database", async () => {
    mockEntitlementFindOne.mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        tenantId: "org-cache",
        planKey: PLAN_KEY.PRO,
        effectiveFrom: new Date("2026-01-01"),
      }),
    });

    const first = await resolveEntitlements("org-cache");
    expect(first.planKey).toBe(PLAN_KEY.PRO);
    expect(mockEntitlementFindOne).toHaveBeenCalledTimes(1);

    // Second call within TTL hits in-memory cache
    const second = await resolveEntitlements("org-cache");
    expect(second.planKey).toBe(PLAN_KEY.PRO);
    expect(mockEntitlementFindOne).toHaveBeenCalledTimes(1);

    // Invalidate cache
    invalidateEntitlementsCache("org-cache");

    // Next call must query the database again
    const third = await resolveEntitlements("org-cache");
    expect(third.planKey).toBe(PLAN_KEY.PRO);
    expect(mockEntitlementFindOne).toHaveBeenCalledTimes(2);
  });

  it("7. Repeated scheduling requests: idempotent repeat succeeds, conflicting change throws 409", async () => {
    const actor = makeActor();
    mockOrgFindOne.mockResolvedValue({ subdomain: "org-repeat", tier: ORGANIZATION_TIER.PROFESSIONAL });
    mockPlanFindOne.mockResolvedValue({ key: PLAN_KEY.STARTER, active: true });

    const scheduledDate = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 1);

    // Existing pending change matches target plan and effective date exactly
    mockEntitlementFindOne.mockResolvedValue({
      tenantId: "org-repeat",
      planKey: PLAN_KEY.PRO,
      pendingChange: {
        planKey: PLAN_KEY.STARTER,
        effectiveFrom: scheduledDate,
      },
    });

    // Idempotent repeat: returns cleanly without modifying DB
    await expect(
      assignPlan(actor, "org-repeat", PLAN_KEY.STARTER, "next_billing_cycle", "repeat request"),
    ).resolves.not.toThrow();
    expect(mockEntitlementFindOneAndUpdate).not.toHaveBeenCalled();

    // Conflicting request: schedule ENTERPRISE while STARTER is already pending
    mockPlanFindOne.mockResolvedValue({ key: PLAN_KEY.ENTERPRISE, active: true });
    await expect(
      assignPlan(actor, "org-repeat", PLAN_KEY.ENTERPRISE, "next_billing_cycle", "conflicting request"),
    ).rejects.toThrow(AssignPlanError);
  });

  it("8. Malformed or invalid pending-change data: safely resolves active plan without throwing", async () => {
    mockEntitlementFindOne.mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        tenantId: "org-malformed",
        planKey: PLAN_KEY.PRO,
        effectiveFrom: new Date("2026-01-01"),
        pendingChange: {
          planKey: PLAN_KEY.STARTER,
          effectiveFrom: new Date("invalid date string"), // Invalid date / NaN
        },
      }),
    });

    const result = await resolveEntitlements("org-malformed");

    // Does not crash; safely resolves current active plan
    expect(result.planKey).toBe(PLAN_KEY.PRO);
    expect(result.source).toBe("assigned");
    expect(mockEntitlementUpdateOne).not.toHaveBeenCalled();
  });

  it("9. Concurrency safety: Stale promotion matching an older effectiveFrom cannot overwrite or clear a rescheduled change to a later date", async () => {
    const maturedPastDate = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const rescheduledLaterDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    // Resolver starts reading document when it was scheduled for maturedPastDate
    mockEntitlementFindOne.mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        tenantId: "org-concurrent-reschedule",
        planKey: PLAN_KEY.PRO,
        effectiveFrom: new Date("2026-01-01"),
        pendingChange: {
          planKey: PLAN_KEY.STARTER,
          effectiveFrom: maturedPastDate,
        },
      }),
    });

    // When resolver initiates promotion, the atomic conditional update must specify maturedPastDate:
    await resolveEntitlements("org-concurrent-reschedule");

    const updateFilter = mockEntitlementUpdateOne.mock.calls[0][0];
    expect(updateFilter).toEqual({
      tenantId: "org-concurrent-reschedule",
      "pendingChange.planKey": PLAN_KEY.STARTER,
      "pendingChange.effectiveFrom": maturedPastDate,
    });

    // If an administrator concurrently rescheduled the same plan (STARTER) to a later date (rescheduledLaterDate),
    // the document in the DB now has pendingChange.effectiveFrom === rescheduledLaterDate.
    // The filter requiring maturedPastDate will match 0 documents in MongoDB, preserving the newer schedule!
    expect(updateFilter["pendingChange.effectiveFrom"]).not.toEqual(rescheduledLaterDate);
  });

  it("10. Legacy future-dated entitlement record: resolves authoritative prior plan from SubscriptionEvent without guessing", async () => {
    const futureDate = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000);

    // Legacy record: future plan is directly in root planKey, effectiveFrom is in future, no pendingChange
    mockEntitlementFindOne.mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        tenantId: "org-legacy-future",
        planKey: PLAN_KEY.STARTER, // prematurely stored future plan
        effectiveFrom: futureDate,
        pendingChange: undefined,
      }),
    });

    // Authoritative SubscriptionEvent holds the true prior plan (PRO)
    mockSubscriptionEventFindOne.mockReturnValue({
      sort: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          tenantId: "org-legacy-future",
          type: "plan_assigned",
          meta: { fromPlanKey: PLAN_KEY.PRO, toPlanKey: PLAN_KEY.STARTER },
        }),
      }),
    });

    const result = await resolveEntitlements("org-legacy-future");

    // Must resolve PRO (active plan), NOT prematurely grant STARTER
    expect(result.planKey).toBe(PLAN_KEY.PRO);
    expect(result.limits.maxUsers).toBe(50);

    // Opportunistic migration to pendingChange representation was dispatched
    expect(mockEntitlementUpdateOne).toHaveBeenCalledWith(
      {
        tenantId: "org-legacy-future",
        planKey: PLAN_KEY.STARTER,
        effectiveFrom: futureDate,
        pendingChange: { $exists: false },
      },
      {
        $set: {
          planKey: PLAN_KEY.PRO,
          pendingChange: {
            planKey: PLAN_KEY.STARTER,
            effectiveFrom: futureDate,
          },
        },
      },
    );
  });

  it("11. Legacy future-dated entitlement with unresolvable prior plan: never guesses, logs security audit, and defaults to permissive default", async () => {
    const futureDate = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000);

    // Legacy record with future date and no pendingChange
    mockEntitlementFindOne.mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        tenantId: "org-legacy-unresolvable",
        planKey: PLAN_KEY.STARTER,
        effectiveFrom: futureDate,
        pendingChange: undefined,
      }),
    });

    // No SubscriptionEvent exists
    mockSubscriptionEventFindOne.mockReturnValue({
      sort: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue(null),
      }),
    });

    // Organization has no tier
    mockOrgFindOne.mockReturnValue({
      lean: vi.fn().mockResolvedValue(null),
    });

    const result = await resolveEntitlements("org-legacy-unresolvable");

    // Never guess: falls back to permissive default to avoid arbitrary access or lockout
    expect(result.source).toBe("permissive_default");
    expect(mockAuditLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: "security",
        tenantId: "org-legacy-unresolvable",
      }),
    );
  });

  describe("Paid-access expiry is enforced by the resolver (the real entitlement path)", () => {
    const paidEntitlement = (tenantId: string, paidAccessEndsAt: Date | undefined) => ({
      tenantId,
      planKey: PLAN_KEY.PRO,
      effectiveFrom: new Date("2026-01-01"),
      paidAccessEndsAt,
    });

    it("serves the paid plan while paid access (period + grace) has not ended", async () => {
      mockEntitlementFindOne.mockReturnValue({
        lean: vi.fn().mockResolvedValue(paidEntitlement("org-paid", new Date(Date.now() + 60_000))),
      });
      expect((await resolveEntitlements("org-paid")).planKey).toBe(PLAN_KEY.PRO);
    });

    it("falls back to FREE once paid access has ended, even if the worker has not run", async () => {
      mockEntitlementFindOne.mockReturnValue({
        lean: vi.fn().mockResolvedValue(paidEntitlement("org-lapsed", new Date(Date.now() - 60_000))),
      });
      expect((await resolveEntitlements("org-lapsed")).planKey).toBe(PLAN_KEY.FREE);
    });

    it("leaves admin-assigned plans (no paid-through date) untouched", async () => {
      mockEntitlementFindOne.mockReturnValue({
        lean: vi.fn().mockResolvedValue(paidEntitlement("org-admin", undefined)),
      });
      expect((await resolveEntitlements("org-admin")).planKey).toBe(PLAN_KEY.PRO);
    });

    it("applies the same expiry in the batch resolver", async () => {
      const { resolveEntitlementsBatch } = await import("@/lib/platform/entitlements/resolve");
      mockEntitlementFind.mockReturnValue({
        lean: vi.fn().mockResolvedValue([
          paidEntitlement("org-batch-lapsed", new Date(Date.now() - 60_000)),
          paidEntitlement("org-batch-paid", new Date(Date.now() + 60_000)),
        ]),
      });
      mockPlanFind.mockReturnValue({
        lean: vi.fn().mockResolvedValue([
          { key: PLAN_KEY.PRO, features: PRO_FEATURES },
          { key: PLAN_KEY.FREE, features: { ...STARTER_FEATURES, modules: ["admin"] } },
        ]),
      });
      const result = await resolveEntitlementsBatch(["org-batch-lapsed", "org-batch-paid"]);
      expect(result.get("org-batch-lapsed")?.planKey).toBe(PLAN_KEY.FREE);
      expect(result.get("org-batch-paid")?.planKey).toBe(PLAN_KEY.PRO);
    });
  });
});
