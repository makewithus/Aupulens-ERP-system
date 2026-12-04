import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import {
  ADMIN_ROLE,
  ORGANIZATION_TYPE,
  PLAN_KEY,
  PLATFORM_EVENT_CATEGORY,
  PLATFORM_EVENT_TYPE,
  PLATFORM_SEVERITY,
} from "@/lib/constants/statuses";

const {
  afterCallbacks,
  mockGetAdminActorFromRequest,
  mockInvalidateSessionTimeoutCache,
  mockRequireCapability,
  mockEmitAudit,
  mockEmitAlert,
  mockCheckSystemErrorSpike,
  mockWithCrossTenantRead,
  mockAuth,
  mockRequireOrgAdmin,
  mockGetTenantInvoices,
  mockAiUsageRecordAggregate,
  mockAiWorkflowRunAggregate,
  mockAiUsageDailyFindOneAndUpdate,
  mockAiUsageDailyAggregate,
  mockAiUsageMonthlyFindOneAndUpdate,
  mockAlertConfigFindOneAndUpdate,
  mockSecurityConfigFindOne,
  mockSecurityConfigFindOneAndUpdate,
  mockRetentionPolicyFind,
  mockRetentionPolicyCreate,
  mockRetentionPolicyCountDocuments,
  mockPlatformAuditLogAggregate,
  mockPlatformAuditLogCountDocuments,
  mockPlatformAuditLogFind,
  mockPlatformAuditLogDeleteMany,
  mockOrgFindOne,
  mockOrgCountDocuments,
  mockOrgFind,
  mockOrgCreate,
  mockOrgFindByIdAndDelete,
  mockOrgUpdateOne,
  mockEntDistinct,
  mockUserCreate,
  mockOrgTypeFindOne,
  mockSchedulerRunFind,
  mockSchedulerRunFindOneAndUpdate,
  mockSchedulerLockDeleteMany,
  mockSchedulerLockCreate,
  mockSchedulerLockDeleteOne,
  mockPlatformAlertFindOne,
  mockPlatformAlertUpdateMany,
  mockPlatformSubscriptionFind,
  mockPlatformSubscriptionCountDocuments,
  mockPlatformPaymentAggregate,
  mockPlatformPaymentCountDocuments,
  mockPlatformPaymentFind,
  mockJobHandlerA,
  mockJobHandlerB,
} = vi.hoisted(() => ({
  afterCallbacks: [] as Array<() => Promise<unknown>>,
  mockGetAdminActorFromRequest: vi.fn(),
  mockInvalidateSessionTimeoutCache: vi.fn(),
  mockRequireCapability: vi.fn().mockResolvedValue(undefined),
  mockEmitAudit: vi.fn().mockResolvedValue(undefined),
  mockEmitAlert: vi.fn().mockResolvedValue(undefined),
  mockCheckSystemErrorSpike: vi.fn().mockResolvedValue(undefined),
  mockWithCrossTenantRead: vi.fn((opts: { run: () => Promise<unknown> }) => opts.run()),
  mockAuth: vi.fn(),
  mockRequireOrgAdmin: vi.fn(),
  mockGetTenantInvoices: vi.fn(),
  mockAiUsageRecordAggregate: vi.fn(),
  mockAiWorkflowRunAggregate: vi.fn(),
  mockAiUsageDailyFindOneAndUpdate: vi.fn(),
  mockAiUsageDailyAggregate: vi.fn(),
  mockAiUsageMonthlyFindOneAndUpdate: vi.fn(),
  mockAlertConfigFindOneAndUpdate: vi.fn(),
  mockSecurityConfigFindOne: vi.fn(),
  mockSecurityConfigFindOneAndUpdate: vi.fn(),
  mockRetentionPolicyFind: vi.fn(),
  mockRetentionPolicyCreate: vi.fn(),
  mockRetentionPolicyCountDocuments: vi.fn(),
  mockPlatformAuditLogAggregate: vi.fn(),
  mockPlatformAuditLogCountDocuments: vi.fn(),
  mockPlatformAuditLogFind: vi.fn(),
  mockPlatformAuditLogDeleteMany: vi.fn(),
  mockOrgFindOne: vi.fn(),
  mockOrgCountDocuments: vi.fn(),
  mockOrgFind: vi.fn(),
  mockOrgCreate: vi.fn(),
  mockOrgFindByIdAndDelete: vi.fn().mockResolvedValue(undefined),
  mockOrgUpdateOne: vi.fn().mockResolvedValue(undefined),
  mockEntDistinct: vi.fn(),
  mockUserCreate: vi.fn(),
  mockOrgTypeFindOne: vi.fn(),
  mockSchedulerRunFind: vi.fn(),
  mockSchedulerRunFindOneAndUpdate: vi.fn(),
  mockSchedulerLockDeleteMany: vi.fn().mockResolvedValue({ deletedCount: 0 }),
  mockSchedulerLockCreate: vi.fn().mockResolvedValue(undefined),
  mockSchedulerLockDeleteOne: vi.fn().mockResolvedValue(undefined),
  mockPlatformAlertFindOne: vi.fn(),
  mockPlatformAlertUpdateMany: vi.fn().mockResolvedValue(undefined),
  mockPlatformSubscriptionFind: vi.fn(),
  mockPlatformSubscriptionCountDocuments: vi.fn(),
  mockPlatformPaymentAggregate: vi.fn(),
  mockPlatformPaymentCountDocuments: vi.fn(),
  mockPlatformPaymentFind: vi.fn(),
  mockJobHandlerA: vi.fn().mockResolvedValue({ ok: true }),
  mockJobHandlerB: vi.fn().mockResolvedValue({ ok: true }),
}));

vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return {
    ...actual,
    after: vi.fn((cb: () => Promise<unknown>) => {
      afterCallbacks.push(cb);
    }),
  };
});

vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/org/rbac", () => ({ requireOrgAdmin: mockRequireOrgAdmin }));
vi.mock("@/lib/platform/auth/adminSession", () => ({
  getAdminActorFromRequest: mockGetAdminActorFromRequest,
  invalidateSessionTimeoutCache: mockInvalidateSessionTimeoutCache,
}));
vi.mock("@/lib/platform/auth/adminRbac", () => ({
  requireCapability: mockRequireCapability,
  AdminForbiddenError: class AdminForbiddenError extends Error {},
}));
vi.mock("@/lib/platform/audit/emit", () => ({ emitPlatformAuditEvent: mockEmitAudit }));
vi.mock("@/lib/platform/alerts/emit", () => ({ emitPlatformAlert: mockEmitAlert }));
vi.mock("@/lib/platform/alerts/conditions", () => ({
  getAlertConfig: vi.fn().mockResolvedValue({ thresholds: {} }),
  checkSystemErrorSpike: mockCheckSystemErrorSpike,
}));
vi.mock("@/lib/platform/tenancy/crossTenant", () => ({
  withCrossTenantRead: mockWithCrossTenantRead,
}));
vi.mock("@/lib/platform/entitlements/resolve", () => ({
  resolveEntitlementsBatch: vi.fn().mockResolvedValue(new Map()),
  getLegacyTierForPlanKey: vi.fn((planKey: string) =>
    planKey === PLAN_KEY.ENTERPRISE ? "enterprise" : planKey === PLAN_KEY.PRO ? "professional" : undefined,
  ),
}));
vi.mock("@/lib/platform/entitlements/assignPlan", () => ({
  assignPlan: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/billing/appendSubscriptionEvent", () => ({
  appendSubscriptionEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/platform/billing/invoiceService", () => ({
  getTenantInvoices: mockGetTenantInvoices,
}));
vi.mock("@/lib/platform/billing/invoiceSpecimen", () => ({
  isSpecimenInvoice: vi.fn().mockReturnValue(false),
}));

vi.mock("@/models/platform/AiUsageRecord", () => ({
  default: { aggregate: mockAiUsageRecordAggregate },
}));
vi.mock("@/models/ai/AiWorkflowRun", () => ({
  default: { aggregate: mockAiWorkflowRunAggregate },
}));
vi.mock("@/models/platform/AiUsageDaily", () => ({
  default: {
    findOneAndUpdate: mockAiUsageDailyFindOneAndUpdate,
    aggregate: mockAiUsageDailyAggregate,
  },
}));
vi.mock("@/models/platform/AiUsageMonthly", () => ({
  default: { findOneAndUpdate: mockAiUsageMonthlyFindOneAndUpdate },
}));
vi.mock("@/models/platform/PlatformAlertConfig", () => ({
  default: { findOneAndUpdate: mockAlertConfigFindOneAndUpdate },
}));
vi.mock("@/models/platform/PlatformSecurityConfig", () => ({
  default: {
    findOne: mockSecurityConfigFindOne,
    findOneAndUpdate: mockSecurityConfigFindOneAndUpdate,
  },
}));
vi.mock("@/models/platform/RetentionPolicy", () => ({
  default: {
    find: mockRetentionPolicyFind,
    create: mockRetentionPolicyCreate,
    countDocuments: mockRetentionPolicyCountDocuments,
  },
}));
vi.mock("@/models/platform/PlatformAuditLog", () => ({
  default: {
    aggregate: mockPlatformAuditLogAggregate,
    countDocuments: mockPlatformAuditLogCountDocuments,
    find: mockPlatformAuditLogFind,
    deleteMany: mockPlatformAuditLogDeleteMany,
  },
}));
vi.mock("@/models/admin/Organization", () => ({
  default: {
    findOne: mockOrgFindOne,
    countDocuments: mockOrgCountDocuments,
    find: mockOrgFind,
    create: mockOrgCreate,
    findByIdAndDelete: mockOrgFindByIdAndDelete,
    updateOne: mockOrgUpdateOne,
  },
}));
vi.mock("@/models/platform/OrganizationEntitlement", () => ({
  default: { distinct: mockEntDistinct },
}));
vi.mock("@/models/platform/OrganizationType", () => ({
  default: { findOne: mockOrgTypeFindOne },
}));
vi.mock("@/models/auth/User", () => ({
  default: {
    create: mockUserCreate,
    aggregate: vi.fn().mockResolvedValue([]),
  },
}));
vi.mock("@/models/admin/ActivityLog", () => ({
  default: { aggregate: vi.fn().mockResolvedValue([]) },
}));
vi.mock("@/models/admin/AiUsage", () => ({
  default: { aggregate: vi.fn().mockResolvedValue([]) },
}));
vi.mock("@/models/platform/SchedulerJobRun", () => ({
  default: {
    find: mockSchedulerRunFind,
    findOneAndUpdate: mockSchedulerRunFindOneAndUpdate,
  },
}));
vi.mock("@/models/platform/SchedulerJobLock", () => ({
  default: {
    deleteMany: mockSchedulerLockDeleteMany,
    create: mockSchedulerLockCreate,
    deleteOne: mockSchedulerLockDeleteOne,
  },
}));
vi.mock("@/models/platform/PlatformAlert", () => ({
  default: {
    findOne: mockPlatformAlertFindOne,
    updateMany: mockPlatformAlertUpdateMany,
  },
}));
vi.mock("@/models/platform/PlatformSubscription", () => ({
  PLATFORM_SUBSCRIPTION_STATUS: { ACTIVE: "active", CANCELED: "canceled" },
  default: {
    find: mockPlatformSubscriptionFind,
    countDocuments: mockPlatformSubscriptionCountDocuments,
  },
}));
vi.mock("@/models/platform/PlatformPayment", () => ({
  PLATFORM_PAYMENT_STATUS: {
    CREATED: "created",
    AUTHORIZED: "authorized",
    CAPTURED: "captured",
    REFUNDED: "refunded",
    FAILED: "failed",
  },
  PLATFORM_PAYMENT_STATUS_VALUES: ["created", "authorized", "captured", "refunded", "failed"],
  default: {
    aggregate: mockPlatformPaymentAggregate,
    countDocuments: mockPlatformPaymentCountDocuments,
    find: mockPlatformPaymentFind,
  },
}));
vi.mock("@/lib/platform/scheduler/registry", () => {
  const jobs = [
    {
      jobId: "job-alpha",
      description: "Alpha job",
      owner: "platform",
      scheduleLabel: "hourly",
      intervalMinutes: 60,
      handler: () => mockJobHandlerA(),
    },
    {
      jobId: "job-beta",
      description: "Beta job",
      owner: "platform",
      scheduleLabel: "hourly",
      intervalMinutes: 60,
      handler: () => mockJobHandlerB(),
    },
  ];
  return {
    JOB_REGISTRY: jobs,
    getJobDefinition: (id: string) => jobs.find((j) => j.jobId === id),
  };
});

describe("Phase 5: Ops, Rollups, Retention, Cache & API Validation", () => {
  const actor = {
    id: "adm_1",
    email: "super@aupulens.com",
    name: "Super",
    role: ADMIN_ROLE.GLOBAL_SUPER_ADMIN,
    sessionId: "sess_1",
  };

  const originalCronSecret = process.env.CRON_SECRET;
  const originalBudget = process.env.SCHEDULER_TIME_BUDGET_MS;

  beforeEach(() => {
    vi.clearAllMocks();
    afterCallbacks.length = 0;
    process.env.CRON_SECRET = "super-secret-cron-token";
    delete process.env.SCHEDULER_TIME_BUDGET_MS;

    mockRequireCapability.mockResolvedValue(undefined);
    mockGetAdminActorFromRequest.mockResolvedValue(actor);

    mockRetentionPolicyFind.mockReturnValue({
      sort: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue([]) }),
    });
    mockPlatformAuditLogFind.mockReturnValue({
      sort: vi.fn().mockReturnValue({
        skip: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue([]) }),
        }),
      }),
    });
    mockPlatformAuditLogCountDocuments.mockResolvedValue(0);

    mockOrgFind.mockReturnValue({
      sort: vi.fn().mockReturnValue({
        skip: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue([]) }),
        }),
      }),
    });
    mockOrgCountDocuments.mockResolvedValue(0);
    mockEntDistinct.mockResolvedValue([]);

    mockPlatformAlertFindOne.mockReturnValue({ lean: vi.fn().mockResolvedValue(null) });
    mockPlatformSubscriptionFind.mockReturnValue({ lean: vi.fn().mockResolvedValue([]) });
    mockPlatformSubscriptionCountDocuments.mockResolvedValue(0);
    mockPlatformPaymentAggregate.mockResolvedValue([]);
    mockPlatformPaymentCountDocuments.mockResolvedValue(0);
    mockPlatformPaymentFind.mockReturnValue({
      sort: vi.fn().mockReturnValue({
        skip: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([]),
        }),
      }),
    });
  });

  afterEach(() => {
    if (originalCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = originalCronSecret;
    if (originalBudget === undefined) delete process.env.SCHEDULER_TIME_BUDGET_MS;
    else process.env.SCHEDULER_TIME_BUDGET_MS = originalBudget;
  });

  it("merges AiUsageRecord and AiWorkflowRun for ai_automation without overwriting tokens or cost", async () => {
    mockAiUsageRecordAggregate.mockResolvedValue([
      {
        _id: { tenantId: "acme", feature: "ai_automation" },
        requestCount: 4,
        errorCount: 0,
        inputTokens: 1200,
        outputTokens: 600,
        estimatedCostUsd: 0.42,
      },
    ]);
    mockAiWorkflowRunAggregate.mockResolvedValue([{ _id: "acme", requestCount: 3 }]);
    mockAiUsageDailyAggregate.mockResolvedValue([
      {
        _id: { tenantId: "acme", feature: "ai_automation" },
        requestCount: 7,
        errorCount: 0,
        inputTokens: 1200,
        outputTokens: 600,
        estimatedCostUsd: 0.42,
      },
    ]);

    const { rollupAiUsageForDay } = await import("@/lib/platform/ai/rollup");
    const result = await rollupAiUsageForDay(new Date("2026-08-01T12:00:00.000Z"));

    expect(result.dailyRows).toBe(1);
    expect(result.monthlyRows).toBe(1);
    expect(mockAiUsageDailyFindOneAndUpdate).toHaveBeenCalledTimes(1);
    const [, updateDoc] = mockAiUsageDailyFindOneAndUpdate.mock.calls[0];
    expect(updateDoc.$set).toEqual(
      expect.objectContaining({
        tenantId: "acme",
        feature: "ai_automation",
        requestCount: 7,
        errorCount: 0,
        inputTokens: 1200,
        outputTokens: 600,
        estimatedCostUsd: 0.42,
      }),
    );
  });

  it("invalidates session timeout cache and rejects invalid security configuration inputs", async () => {
    mockSecurityConfigFindOne.mockReturnValue({
      lean: vi.fn().mockResolvedValue({ singleton: true, sessionTimeoutHours: 8 }),
    });
    mockSecurityConfigFindOneAndUpdate.mockReturnValue({
      lean: vi.fn().mockResolvedValue({ singleton: true, sessionTimeoutHours: 12 }),
    });

    const { updateSecurityConfiguration, SecurityConfigError } = await import(
      "@/lib/platform/security/securityConfig"
    );

    await expect(
      updateSecurityConfiguration(actor, { sessionTimeoutHours: Number.NaN }, "Adjust timeout"),
    ).rejects.toThrow(SecurityConfigError);

    await expect(
      updateSecurityConfiguration(
        actor,
        { alerts: { bogus_alert: 5 } as unknown as Record<string, number> },
        "Bad alert key",
      ),
    ).rejects.toThrow(/Unsupported alert config key/);

    await expect(
      updateSecurityConfiguration(
        actor,
        { sessionTimeoutHours: 12 },
        123 as unknown as string,
      ),
    ).rejects.toThrow(/reason is required/i);

    await updateSecurityConfiguration(actor, { sessionTimeoutHours: 12 }, "Tighten policy");
    expect(mockInvalidateSessionTimeoutCache).toHaveBeenCalledTimes(1);
  });

  it("picks deterministic newest retention policy and keeps platform-global (null tenantId) logs", async () => {
    const sortMock = vi.fn().mockReturnValue({
      lean: vi.fn().mockResolvedValue([
        {
          _id: "p_newer",
          organizationType: ORGANIZATION_TYPE.SME,
          eventCategory: PLATFORM_EVENT_CATEGORY.AUTH,
          retentionDays: 90,
          isDefault: false,
        },
        {
          _id: "p_older",
          organizationType: ORGANIZATION_TYPE.SME,
          eventCategory: PLATFORM_EVENT_CATEGORY.AUTH,
          retentionDays: 45,
          isDefault: false,
        },
      ]),
    });
    mockRetentionPolicyFind.mockReturnValue({ sort: sortMock });

    mockOrgFindOne.mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        organizationType: ORGANIZATION_TYPE.SME,
        settings: { country: "India" },
      }),
    });

    const { resolveRetentionDays, runRetentionSweep } = await import(
      "@/lib/platform/audit/retention"
    );
    const days = await resolveRetentionDays(
      "acme",
      PLATFORM_EVENT_CATEGORY.AUTH,
      PLATFORM_EVENT_TYPE.LOGIN_SUCCESS,
    );
    expect(days).toBe(90);
    expect(sortMock).toHaveBeenCalledWith({ updatedAt: -1, createdAt: -1, _id: -1 });

    mockOrgFindOne.mockClear();
    mockPlatformAuditLogAggregate.mockResolvedValue([
      {
        _id: {
          tenantId: "__platform__",
          eventCategory: PLATFORM_EVENT_CATEGORY.PLATFORM,
          eventType: PLATFORM_EVENT_TYPE.SCHEDULER_JOB_RUN_MANUAL,
        },
        oldest: new Date(0),
      },
    ]);
    mockPlatformAuditLogCountDocuments.mockResolvedValue(4);
    mockPlatformAuditLogDeleteMany.mockReturnValue({
      setOptions: vi.fn().mockResolvedValue({ deletedCount: 4 }),
    });

    // Platform-global (null tenantId) logs are kept: never swept without an owner decision.
    const sweep = await runRetentionSweep();
    expect(sweep).toEqual({ groupsSwept: 0, rowsDeleted: 0 });
    expect(mockOrgFindOne).not.toHaveBeenCalled();
    expect(mockPlatformAuditLogDeleteMany).not.toHaveBeenCalled();
  });

  it("escapes regex search, clamps NaN pagination, and supports planKey filtering in listOrganizations", async () => {
    mockEntDistinct
      .mockResolvedValueOnce(["ent_tenant"])
      .mockResolvedValueOnce(["ent_tenant", "other_tenant"]);

    const { listOrganizations } = await import("@/lib/platform/organizations/list");
    await listOrganizations(actor, "list check", {
      page: Number.NaN,
      pageSize: Number.POSITIVE_INFINITY,
      planKey: PLAN_KEY.PRO,
      search: "acme.corp+(test)",
    });

    expect(mockOrgFind).toHaveBeenCalledWith(
      expect.objectContaining({
        $and: expect.arrayContaining([
          expect.objectContaining({
            $or: expect.arrayContaining([
              expect.objectContaining({ subdomain: { $in: ["ent_tenant"] } }),
            ]),
          }),
          expect.objectContaining({
            $or: expect.arrayContaining([
              expect.objectContaining({
                name: { $regex: "acme\\.corp\\+\\(test\\)", $options: "i" },
              }),
            ]),
          }),
        ]),
      }),
    );

    const sortResult = mockOrgFind.mock.results[0].value.sort.mock.results[0].value;
    expect(sortResult.skip).toHaveBeenCalledWith(0);
    const skipResult = sortResult.skip.mock.results[0].value;
    expect(skipResult.limit).toHaveBeenCalledWith(25);
  });

  it("validates org/owner names and rolls back created organization if User.create fails", async () => {
    mockOrgFindOne.mockResolvedValue(null);
    mockOrgTypeFindOne.mockReturnValue({ lean: vi.fn().mockResolvedValue(null) });
    mockOrgCreate.mockResolvedValue({
      _id: "org_created_1",
      subdomain: "newco",
      save: vi.fn(),
    });
    mockUserCreate.mockRejectedValue(new Error("user insert failure"));

    const { createOrganization, OrganizationCreateError } = await import(
      "@/lib/platform/organizations/create"
    );

    await expect(
      createOrganization(actor, {
        name: "   ",
        subdomain: "newco",
        organizationType: ORGANIZATION_TYPE.SME,
        ownerName: "Owner",
        ownerEmail: "owner@newco.com",
        ownerPassword: "password123",
        ownerPhone: "+919876543210",
      }),
    ).rejects.toThrow(OrganizationCreateError);

    await expect(
      createOrganization(actor, {
        name: "New Co",
        subdomain: "newco",
        organizationType: ORGANIZATION_TYPE.SME,
        ownerName: "Owner",
        ownerEmail: "owner@newco.com",
        ownerPassword: "password123",
        ownerPhone: "+919876543210",
      }),
    ).rejects.toThrow(/user insert failure/);

    expect(mockOrgFindByIdAndDelete).toHaveBeenCalledWith("org_created_1");
  });

  it("reaps expired scheduler locks before acquiring and enforces time budget across jobs", async () => {
    mockSchedulerRunFind.mockReturnValue({ lean: vi.fn().mockResolvedValue([]) });
    mockSchedulerLockCreate.mockResolvedValue(undefined);
    mockSchedulerRunFindOneAndUpdate.mockResolvedValue(undefined);

    process.env.SCHEDULER_TIME_BUDGET_MS = "10";
    mockJobHandlerA.mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, 25));
      return { ok: true };
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { runDueJobs } = await import("@/lib/platform/scheduler/runner");
    const result = await runDueJobs("run-due");
    warnSpy.mockRestore();

    expect(result.ran).toEqual(["job-alpha"]);
    expect(mockJobHandlerB).not.toHaveBeenCalled();

    delete process.env.SCHEDULER_TIME_BUDGET_MS;
    const ranResult = await runDueJobs("run-due");
    expect(ranResult.ran).toEqual(["job-alpha", "job-beta"]);
    expect(mockJobHandlerB).toHaveBeenCalledTimes(1);
    expect(mockSchedulerLockDeleteMany).toHaveBeenCalledWith({
      jobId: "job-alpha",
      expiresAt: { $lte: expect.any(Date) },
    });
  });

  it("validates query/JSON/enum/date/cron inputs across Phase 5 API routes", async () => {
    const { GET: getOrgs } = await import("@/app/api/platform/organizations/route");
    const { PATCH: patchConfig } = await import(
      "@/app/api/platform/organizations/[id]/configuration/route"
    );
    const { PATCH: patchOverride } = await import(
      "@/app/api/platform/organizations/[id]/entitlement-override/route"
    );
    const { PATCH: patchSecurity } = await import("@/app/api/platform/security-config/route");
    const { POST: postRetention } = await import("@/app/api/platform/retention-policies/route");
    const { GET: getAuditLogs } = await import("@/app/api/platform/audit-logs/route");
    const { GET: getSecurityLog } = await import("@/app/api/platform/security-log/route");
    const { GET: getInvoices } = await import("@/app/api/platform/billing/invoices/route");
    const { GET: getAnalytics } = await import(
      "@/app/api/platform/billing/admin/analytics/route"
    );
    const { POST: postRunDue } = await import("@/app/api/platform/scheduler/run-due/route");

    // 1. organizations enum + NaN pagination
    const badOrgRes = await getOrgs(
      new Request("http://localhost:3000/api/platform/organizations?status=not_a_status"),
    );
    expect(badOrgRes.status).toBe(400);

    // 2. configuration malformed JSON
    const badCfgRes = await patchConfig(
      new Request("http://localhost:3000/api/platform/organizations/acme/configuration", {
        method: "PATCH",
        body: "{bad",
      }),
      { params: Promise.resolve({ id: "acme" }) },
    );
    expect(badCfgRes.status).toBe(400);

    // 3. entitlement-override non-object overrides
    const badOvrRes = await patchOverride(
      new Request("http://localhost:3000/api/platform/organizations/acme/entitlement-override", {
        method: "PATCH",
        body: JSON.stringify({ overrides: ["bad"], reason: "test" }),
      }),
      { params: Promise.resolve({ id: "acme" }) },
    );
    expect(badOvrRes.status).toBe(400);

    // 4. security-config malformed JSON
    const badSecRes = await patchSecurity(
      new Request("http://localhost:3000/api/platform/security-config", {
        method: "PATCH",
        body: "[]",
      }),
    );
    expect(badSecRes.status).toBe(400);

    // 5. retention-policies float/zero days + invalid enum
    const badRetRes = await postRetention(
      new Request("http://localhost:3000/api/platform/retention-policies", {
        method: "POST",
        body: JSON.stringify({ retentionDays: 1.5 }),
      }),
    );
    expect(badRetRes.status).toBe(400);

    mockRetentionPolicyCreate.mockResolvedValue({ _id: "ret_1" });
    const okRetRes = await postRetention(
      new Request("http://localhost:3000/api/platform/retention-policies", {
        method: "POST",
        body: JSON.stringify({
          organizationType: "",
          eventCategory: PLATFORM_EVENT_CATEGORY.AUTH,
          retentionDays: 90,
        }),
      }),
    );
    expect(okRetRes.status).toBe(201);
    expect(mockRetentionPolicyCreate).toHaveBeenCalledWith(
      expect.objectContaining({ organizationType: undefined, retentionDays: 90 }),
    );

    // 6. audit-logs & security-log normalize severity case & clamp NaN
    const okAudit = await getAuditLogs(
      new Request("http://localhost:3000/api/platform/audit-logs?severity=INFO&page=NaN"),
    );
    expect(okAudit.status).toBe(200);
    expect(mockPlatformAuditLogFind).toHaveBeenCalledWith(
      expect.objectContaining({ severity: PLATFORM_SEVERITY.INFO }),
    );

    const badSecLog = await getSecurityLog(
      new Request("http://localhost:3000/api/platform/security-log?severity=INVALID"),
    );
    expect(badSecLog.status).toBe(400);

    // 7. billing/invoices clamps NaN page & oversized limit
    mockAuth.mockResolvedValue({ user: { tenantId: "acme" } });
    mockRequireOrgAdmin.mockResolvedValue({ role: "admin" });
    mockGetTenantInvoices.mockResolvedValue({ invoices: [], total: 0 });
    const invRes = await getInvoices(
      new NextRequest("http://localhost:3000/api/platform/billing/invoices?page=abc&limit=999"),
    );
    expect(invRes.status).toBe(200);
    const invJson = await invRes.json();
    expect(invJson.pagination).toEqual({ page: 1, limit: 50, total: 0, totalPages: 0 });

    // 8. billing/admin/analytics invalid date & range order
    const badDateRes = await getAnalytics(
      new NextRequest("http://localhost:3000/api/platform/billing/admin/analytics?startDate=nope"),
    );
    expect(badDateRes.status).toBe(400);

    const badRangeRes = await getAnalytics(
      new NextRequest(
        "http://localhost:3000/api/platform/billing/admin/analytics?startDate=2026-09-10&endDate=2026-09-01",
      ),
    );
    expect(badRangeRes.status).toBe(400);

    // 9. scheduler/run-due timing-safe check & safe after() error handling
    const badCron = await postRunDue(
      new NextRequest("http://localhost:3000/api/platform/scheduler/run-due", {
        headers: { authorization: "Bearer wrong" },
      }),
    );
    expect(badCron.status).toBe(401);

    mockSchedulerRunFind.mockImplementation(() => {
      throw new Error("db error in background");
    });
    const okCron = await postRunDue(
      new NextRequest("http://localhost:3000/api/platform/scheduler/run-due", {
        headers: { authorization: "Bearer super-secret-cron-token" },
      }),
    );
    expect(okCron.status).toBe(200);
    expect(afterCallbacks).toHaveLength(1);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(afterCallbacks[0]()).resolves.toBeUndefined();
    errSpy.mockRestore();
  });
});
