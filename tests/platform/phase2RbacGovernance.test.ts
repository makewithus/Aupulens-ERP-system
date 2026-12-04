import { describe, it, expect, vi, beforeEach } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import { ADMIN_ACCESS_REQUEST_STATUS, ADMIN_ACCESS_SCOPE, ADMIN_CAPABILITY, ADMIN_ROLE, ENTITY_STATUS, ORGANIZATION_STATUS, SUBSCRIPTION_STATUS } from "@/lib/constants/statuses";

process.env.ADMIN_SESSION_SECRET = "d".repeat(40);
process.env.NEXT_PUBLIC_APP_ROOT_DOMAIN = "aupulens.online";
process.env.NEXT_PUBLIC_APP_BASE_URL = "https://aupulens.online";

const {
  mockGetAdminActorFromRequest,
  mockRequireCapability,
  mockHasCapability,
  mockAssertOrganizationDetailAccess,
  mockEmitAudit,
  mockAuth,
  mockAccessRequestFindById,
  mockAccessRequestFindOneAndUpdate,
  mockAccessRequestFind,
  mockAdminUserFindById,
  mockOrgFindById,
  mockOrgFindOne,
  mockUserUpdateMany,
  mockEntitlementFindOne,
  mockEntitlementFindOneAndUpdate,
  mockGetInvoiceById,
  mockBuildPdf,
  mockResolveEntitlements,
  mockAiLimitFindOne,
  mockAiOverageFindOne,
  mockAppendSubscriptionEvent,
  mockInvalidateEntitlementsCache,
} = vi.hoisted(() => ({
  mockGetAdminActorFromRequest: vi.fn(),
  mockRequireCapability: vi.fn(),
  mockHasCapability: vi.fn(),
  mockAssertOrganizationDetailAccess: vi.fn(),
  mockEmitAudit: vi.fn().mockResolvedValue(undefined),
  mockAuth: vi.fn(),
  mockAccessRequestFindById: vi.fn(),
  mockAccessRequestFindOneAndUpdate: vi.fn(),
  mockAccessRequestFind: vi.fn(),
  mockAdminUserFindById: vi.fn(),
  mockOrgFindById: vi.fn(),
  mockOrgFindOne: vi.fn(),
  mockUserUpdateMany: vi.fn().mockResolvedValue({ modifiedCount: 2 }),
  mockEntitlementFindOne: vi.fn(),
  mockEntitlementFindOneAndUpdate: vi.fn().mockResolvedValue({}),
  mockGetInvoiceById: vi.fn(),
  mockBuildPdf: vi.fn().mockResolvedValue(new Uint8Array([37, 80, 68, 70])),
  mockResolveEntitlements: vi.fn().mockResolvedValue({
    planKey: "starter",
    modules: ["crm"],
    limits: {},
    featureFlags: {},
    source: "assigned",
  }),
  mockAiLimitFindOne: vi.fn(),
  mockAiOverageFindOne: vi.fn(),
  mockAppendSubscriptionEvent: vi.fn().mockResolvedValue(undefined),
  mockInvalidateEntitlementsCache: vi.fn(),
}));

class MockAdminForbiddenError extends Error {
  constructor(capability: string) {
    super(`Forbidden: missing ${capability}`);
    this.name = "AdminForbiddenError";
  }
}

class MockAdminAccessGrantRequiredError extends Error {
  constructor(role: string, tenantId: string) {
    super(`Grant required for ${role} on ${tenantId}`);
    this.name = "AdminAccessGrantRequiredError";
  }
}

vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/platform/auth/adminSession", () => ({
  getAdminActorFromRequest: mockGetAdminActorFromRequest,
}));
vi.mock("@/lib/platform/auth/adminRbac", () => ({
  requireCapability: mockRequireCapability,
  hasCapability: mockHasCapability,
  AdminForbiddenError: MockAdminForbiddenError,
}));
vi.mock("@/lib/platform/access/status", () => ({
  assertOrganizationDetailAccess: mockAssertOrganizationDetailAccess,
  AdminAccessGrantRequiredError: MockAdminAccessGrantRequiredError,
}));
vi.mock("@/lib/platform/audit/emit", () => ({
  emitPlatformAuditEvent: mockEmitAudit,
}));
vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/models/platform/AdminAccessRequest", () => ({
  default: {
    findById: mockAccessRequestFindById,
    findOneAndUpdate: mockAccessRequestFindOneAndUpdate,
    find: mockAccessRequestFind,
    create: vi.fn(),
  },
}));
vi.mock("@/models/platform/AdminUser", () => ({
  default: {
    findById: mockAdminUserFindById,
    countDocuments: vi.fn().mockResolvedValue(1),
  },
}));
vi.mock("@/models/admin/Organization", () => ({
  default: {
    findById: mockOrgFindById,
    findOne: mockOrgFindOne,
    findByIdAndDelete: vi.fn(),
    countDocuments: vi.fn().mockResolvedValue(1),
  },
}));
vi.mock("@/models/auth/User", () => ({
  default: {
    updateMany: mockUserUpdateMany,
    findById: vi.fn(),
    findOne: vi.fn(),
    create: vi.fn(),
  },
}));
vi.mock("@/models/platform/OrganizationEntitlement", () => ({
  default: {
    findOne: mockEntitlementFindOne,
    findOneAndUpdate: mockEntitlementFindOneAndUpdate,
  },
}));
vi.mock("@/models/platform/AiLimit", () => ({
  default: { findOne: mockAiLimitFindOne },
}));
vi.mock("@/models/platform/AiOverageConfig", () => ({
  default: { findOne: mockAiOverageFindOne },
}));
vi.mock("@/models/platform/PlatformInvoice", () => ({ default: {} }));
vi.mock("@/lib/platform/billing/invoiceService", () => ({
  getInvoiceById: mockGetInvoiceById,
}));
vi.mock("@/lib/platform/billing/invoicePdf", () => ({
  buildPlatformInvoicePdf: mockBuildPdf,
}));
vi.mock("@/lib/platform/entitlements/resolve", () => ({
  resolveEntitlements: mockResolveEntitlements,
  bridgeTierToPlanKey: vi.fn((tier: string) => (tier === "enterprise" ? "enterprise" : tier === "professional" ? "pro" : "starter")),
  invalidateEntitlementsCache: mockInvalidateEntitlementsCache,
}));
vi.mock("@/lib/billing/appendSubscriptionEvent", () => ({
  appendSubscriptionEvent: mockAppendSubscriptionEvent,
}));
vi.mock("@/models/platform/PlatformAlert", () => ({
  default: { find: vi.fn(() => ({ sort: () => ({ limit: () => ({ lean: vi.fn().mockResolvedValue([]) }) }) })) },
}));
vi.mock("@/models/platform/ApiKey", () => ({ default: { countDocuments: vi.fn().mockResolvedValue(0) } }));
vi.mock("@/models/platform/ApiUsage", () => ({ default: { countDocuments: vi.fn().mockResolvedValue(0) } }));
vi.mock("@/models/platform/Plan", () => ({
  default: { find: vi.fn(() => ({ sort: () => ({ lean: vi.fn().mockResolvedValue([]) }) })), findOne: vi.fn(() => ({ lean: vi.fn().mockResolvedValue(null) })) },
}));
vi.mock("@/models/platform/RetentionPolicy", () => ({
  default: { find: vi.fn(() => ({ sort: () => ({ lean: vi.fn().mockResolvedValue([]) }) })) },
}));
vi.mock("@/models/platform/PlatformAuditLog", () => ({
  default: { countDocuments: vi.fn().mockResolvedValue(0) },
}));
vi.mock("@/lib/platform/scheduler/runner", () => ({
  getJobStatuses: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/lib/platform/billing/scheduledWorker", () => ({
  runScheduledBillingOperations: vi.fn().mockResolvedValue({ errors: [] }),
}));
vi.mock("@/lib/platform/ai/dashboard", () => ({
  getPlatformAiUsageSummary: vi.fn().mockResolvedValue({}),
}));
vi.mock("@/lib/platform/dashboard", () => ({
  getDashboardKpis: vi.fn().mockResolvedValue({}),
  getDashboardPanels: vi.fn().mockResolvedValue({}),
}));
vi.mock("@/lib/platform/tenancy/crossTenant", () => ({
  countOrganizations: vi.fn().mockResolvedValue(1),
  withCrossTenantRead: vi.fn(async (opts: { actor: unknown; capability: string; run: () => Promise<unknown> }) => {
    await mockRequireCapability(opts.actor, opts.capability);
    return opts.run();
  }),
}));

describe("Phase 2 RBAC, Access-Request Gates & Master-Admin Governance", () => {
  const adminId1 = new mongoose.Types.ObjectId().toString();
  const adminId2 = new mongoose.Types.ObjectId().toString();
  const reqId = new mongoose.Types.ObjectId().toString();
  const orgId = new mongoose.Types.ObjectId().toString();

  beforeEach(() => {
    vi.clearAllMocks();
    mockRequireCapability.mockResolvedValue(undefined);
    mockHasCapability.mockResolvedValue(true);
    mockAssertOrganizationDetailAccess.mockResolvedValue(undefined);
    mockEntitlementFindOne.mockReturnValue({ select: () => ({ lean: vi.fn().mockResolvedValue({ overrides: null }) }) });
    mockAiLimitFindOne.mockReturnValue({ lean: vi.fn().mockResolvedValue(null) });
    mockAiOverageFindOne.mockReturnValue({ lean: vi.fn().mockResolvedValue(null) });
  });

  it("blocks /organizations/[id]/plan and /ai-limits when assertOrganizationDetailAccess rejects", async () => {
    mockGetAdminActorFromRequest.mockResolvedValue({ id: adminId1, role: ADMIN_ROLE.SUPPORT_ADMIN, email: "s@a.com", name: "Sup" });
    mockAssertOrganizationDetailAccess.mockRejectedValue(new MockAdminAccessGrantRequiredError(ADMIN_ROLE.SUPPORT_ADMIN, "acme"));

    const { GET: getPlan } = await import("@/app/api/platform/organizations/[id]/plan/route");
    const planRes = await getPlan(new Request("http://localhost/api/platform/organizations/acme/plan"), {
      params: Promise.resolve({ id: "acme" }),
    });
    expect(planRes.status).toBe(403);

    const { GET: getAiLimits } = await import("@/app/api/platform/organizations/[id]/ai-limits/route");
    const aiRes = await getAiLimits(new Request("http://localhost/api/platform/organizations/acme/ai-limits"), {
      params: Promise.resolve({ id: "acme" }),
    });
    expect(aiRes.status).toBe(403);
  });

  it("gates platform admin invoice PDF behind VIEW_BILLING + assertOrganizationDetailAccess and logs audit", async () => {
    mockGetAdminActorFromRequest.mockResolvedValue({ id: adminId1, role: ADMIN_ROLE.SUPPORT_ADMIN, email: "s@a.com", name: "Sup" });
    mockGetInvoiceById.mockResolvedValue({ id: "inv-1", tenantId: "acme", invoiceNumber: "INV-001" });
    mockAssertOrganizationDetailAccess.mockRejectedValueOnce(new MockAdminAccessGrantRequiredError(ADMIN_ROLE.SUPPORT_ADMIN, "acme"));

    const { GET } = await import("@/app/api/platform/billing/invoices/[id]/pdf/route");
    const resDenied = await GET(new NextRequest("http://localhost/api/platform/billing/invoices/inv-1/pdf"), {
      params: Promise.resolve({ id: "inv-1" }),
    });
    expect(resDenied.status).toBe(403);

    // Without VIEW_BILLING, platform admin must get 403 (never fall through to tenant session)
    mockRequireCapability.mockRejectedValueOnce(new MockAdminForbiddenError(ADMIN_CAPABILITY.VIEW_BILLING));
    const resNoCap = await GET(new NextRequest("http://localhost/api/platform/billing/invoices/inv-1/pdf"), {
      params: Promise.resolve({ id: "inv-1" }),
    });
    expect(resNoCap.status).toBe(403);

    // With grant and VIEW_BILLING, PDF streams and emits CROSS_TENANT_READ audit
    mockRequireCapability.mockResolvedValue(undefined);
    mockAssertOrganizationDetailAccess.mockResolvedValueOnce(undefined);
    const resOk = await GET(new NextRequest("http://localhost/api/platform/billing/invoices/inv-1/pdf"), {
      params: Promise.resolve({ id: "inv-1" }),
    });
    expect(resOk.status).toBe(200);
    expect(mockEmitAudit).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "acme" }));
  });

  it("prevents self-approval and verifies active requester status/role in approveOrgAccess", async () => {
    const { approveOrgAccess, AccessRequestError } = await import("@/lib/platform/access/request");

    mockAccessRequestFindById.mockResolvedValue({
      _id: reqId,
      adminUserId: adminId1,
      tenantId: "acme",
      requestedScope: ADMIN_ACCESS_SCOPE.READ,
      status: ADMIN_ACCESS_REQUEST_STATUS.PENDING,
    });

    // Self-approval blocked
    await expect(
      approveOrgAccess({ id: adminId1, role: ADMIN_ROLE.SECURITY_ADMIN, email: "a@b.com", name: "A", sessionId: "sess-1" }, reqId),
    ).rejects.toThrow(AccessRequestError);

    // Suspended requester blocked
    mockAdminUserFindById.mockReturnValueOnce({
      select: () => ({ lean: vi.fn().mockResolvedValue({ role: ADMIN_ROLE.SUPPORT_ADMIN, status: ENTITY_STATUS.INACTIVE }) }),
    });
    await expect(
      approveOrgAccess({ id: adminId2, role: ADMIN_ROLE.SECURITY_ADMIN, email: "b@b.com", name: "B", sessionId: "sess-1" }, reqId),
    ).rejects.toThrow(/no longer active/i);

    // Valid approval logs real requester role (SUPPORT_ADMIN, not hardcoded "admin")
    mockAdminUserFindById.mockReturnValueOnce({
      select: () => ({ lean: vi.fn().mockResolvedValue({ role: ADMIN_ROLE.SUPPORT_ADMIN, status: ENTITY_STATUS.ACTIVE }) }),
    });
    mockAccessRequestFindOneAndUpdate.mockResolvedValueOnce({
      _id: reqId,
      adminUserId: adminId1,
      tenantId: "acme",
      requestedScope: ADMIN_ACCESS_SCOPE.READ,
    });
    await approveOrgAccess({ id: adminId2, role: ADMIN_ROLE.SECURITY_ADMIN, email: "b@b.com", name: "B", sessionId: "sess-1" }, reqId);
    expect(mockEmitAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: expect.objectContaining({ id: adminId1, role: ADMIN_ROLE.SUPPORT_ADMIN }),
      }),
    );
  });

  it("checks approver capability BEFORE revealing request status in endOrgAccessSession and scopes listAccessRequests", async () => {
    const { endOrgAccessSession, listAccessRequests } = await import("@/lib/platform/access/request");

    // Non-owner trying to end a DENIED session gets Forbidden BEFORE 409 status leak
    mockAccessRequestFindById.mockResolvedValueOnce({
      _id: reqId,
      adminUserId: adminId1,
      tenantId: "acme",
      status: ADMIN_ACCESS_REQUEST_STATUS.DENIED,
    });
    mockRequireCapability.mockRejectedValueOnce(new MockAdminForbiddenError(ADMIN_CAPABILITY.APPROVE_ORG_ACCESS));
    await expect(
      endOrgAccessSession({ id: adminId2, role: ADMIN_ROLE.READ_ONLY_ADMIN, email: "r@b.com", name: "R", sessionId: "sess-1" }, reqId),
    ).rejects.toThrow(MockAdminForbiddenError);

    // listAccessRequests scopes REQUEST_ORG_ACCESS-only callers to own requests
    mockHasCapability.mockResolvedValue(false); // cannot APPROVE/VIEW_SECURITY/VIEW_AUDIT
    mockRequireCapability.mockResolvedValueOnce(undefined); // has REQUEST_ORG_ACCESS
    mockAccessRequestFind.mockReturnValueOnce({ sort: () => ({ limit: () => ({ lean: vi.fn().mockResolvedValue([]) }) }) });
    await listAccessRequests({ id: adminId1, role: ADMIN_ROLE.SUPPORT_ADMIN, email: "s@b.com", name: "S", sessionId: "sess-1" });
    expect(mockAccessRequestFind).toHaveBeenCalledWith({ adminUserId: adminId1 });
  });

  it("uses requireCapability across read endpoints & returns 403 for unauthorized billing cron caller", async () => {
    mockGetAdminActorFromRequest.mockResolvedValue({ id: adminId1, role: ADMIN_ROLE.READ_ONLY_ADMIN, email: "r@b.com", name: "R" });
    mockHasCapability.mockResolvedValue(false);
    mockRequireCapability.mockRejectedValue(new MockAdminForbiddenError("forbidden"));

    const { GET: getAlerts } = await import("@/app/api/platform/alerts/route");
    const { GET: getApiMon } = await import("@/app/api/platform/api-monitoring/route");
    const { GET: getPlans } = await import("@/app/api/platform/plans/route");
    const { GET: getPlanKey } = await import("@/app/api/platform/plans/[key]/route");
    const { GET: getRet } = await import("@/app/api/platform/retention-policies/route");
    const { GET: getJobs } = await import("@/app/api/platform/scheduler/jobs/route");
    const { GET: getDash } = await import("@/app/api/platform/dashboard/summary/route");
    const { POST: postBillingCron } = await import("@/app/api/platform/billing/cron/process-scheduled-changes/route");

    expect((await getAlerts(new Request("http://localhost/api/platform/alerts"))).status).toBe(403);
    expect((await getApiMon(new Request("http://localhost/api/platform/api-monitoring"))).status).toBe(403);
    expect((await getPlans(new Request("http://localhost/api/platform/plans"))).status).toBe(403);
    expect((await getPlanKey(new Request("http://localhost/api/platform/plans/pro"), { params: Promise.resolve({ key: "pro" }) })).status).toBe(403);
    expect((await getRet(new Request("http://localhost/api/platform/retention-policies"))).status).toBe(403);
    expect((await getJobs(new Request("http://localhost/api/platform/scheduler/jobs"))).status).toBe(403);
    expect((await getDash(new Request("http://localhost/api/platform/dashboard/summary"))).status).toBe(403);
    expect((await postBillingCron(new NextRequest("http://localhost/api/platform/billing/cron/process-scheduled-changes", { method: "POST" }))).status).toBe(403);
  });

  it("hardens master-admin auth (subdomain/stale/role), archives instead of hard-deleting, and filters reserved suggestions", async () => {
    const { DELETE, PATCH } = await import("@/app/api/master-admin/tenants/[id]/route");
    const { GET: checkSubdomain } = await import("@/app/api/master-admin/tenants/check/route");

    // Tenant subdomain blocked even with master-admin session
    mockAuth.mockResolvedValue({ user: { id: "m1", role: "master-admin" } });
    const subRes = await DELETE(
      new NextRequest("https://acme.aupulens.online/api/master-admin/tenants/" + orgId, {
        method: "DELETE",
        headers: { host: "acme.aupulens.online" },
      }),
      { params: Promise.resolve({ id: orgId }) },
    );
    expect(subRes.status).toBe(403);

    // Non-master-admin rejected with 403 on main host
    mockAuth.mockResolvedValue({ user: { id: "u1", role: "admin" } });
    const nonMasterRes = await PATCH(
      new NextRequest("https://aupulens.online/api/master-admin/tenants/" + orgId, {
        method: "PATCH",
        headers: { host: "aupulens.online" },
        body: JSON.stringify({ isActive: false }),
      }),
      { params: Promise.resolve({ id: orgId }) },
    );
    expect(nonMasterRes.status).toBe(403);

    // Valid master-admin DELETE archives org + disables users instead of hard-deleting
    mockAuth.mockResolvedValue({ user: { id: "m1", role: "master-admin" } });
    const saveMock = vi.fn().mockResolvedValue(undefined);
    const orgDoc = {
      _id: orgId,
      subdomain: "acme",
      isActive: true,
      status: ORGANIZATION_STATUS.ACTIVE,
      subscriptionStatus: SUBSCRIPTION_STATUS.ACTIVE,
      save: saveMock,
    };
    mockOrgFindById.mockResolvedValue(orgDoc);
    const delRes = await DELETE(
      new NextRequest("https://aupulens.online/api/master-admin/tenants/" + orgId, {
        method: "DELETE",
        headers: { host: "aupulens.online" },
      }),
      { params: Promise.resolve({ id: orgId }) },
    );
    expect(delRes.status).toBe(200);
    expect(orgDoc.status).toBe(ORGANIZATION_STATUS.ARCHIVED);
    expect(orgDoc.isActive).toBe(false);
    expect(orgDoc.subscriptionStatus).toBe(SUBSCRIPTION_STATUS.CANCELLED);
    expect(saveMock).toHaveBeenCalled();
    expect(mockUserUpdateMany).toHaveBeenCalledWith(
      { tenantId: "acme" },
      { $set: { status: ENTITY_STATUS.INACTIVE } },
    );
    expect(mockEmitAudit).toHaveBeenCalled();

    // Reserved subdomain check never returns invalid/reserved suggestions
    mockOrgFindOne.mockReturnValue({ lean: vi.fn().mockResolvedValue(null) });
    const chkRes = await checkSubdomain(
      new NextRequest("https://aupulens.online/api/master-admin/tenants/check?subdomain=default-tenant", {
        headers: { host: "aupulens.online" },
      }),
    );
    expect(chkRes.status).toBe(200);
    const chkData = await chkRes.json();
    expect(chkData.available).toBe(false);
    expect(chkData.suggestions.length).toBeGreaterThan(0);
    expect(chkData.suggestions).not.toContain("default-tenant");
  });
});