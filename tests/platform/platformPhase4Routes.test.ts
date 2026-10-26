import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { GET as getInvoicesRoute } from "@/app/api/platform/billing/invoices/route";
import { GET as getInvoicePdfRoute } from "@/app/api/platform/billing/invoices/[id]/pdf/route";
import { POST as cronScheduledRoute } from "@/app/api/platform/billing/cron/process-scheduled-changes/route";
import { GET as getAdminAnalyticsRoute } from "@/app/api/platform/billing/admin/analytics/route";

const {
  mockAuth,
  mockRequireOrgAdmin,
  mockGetAdminActorFromRequest,
  mockHasCapability,
  mockRequireCapability,
  mockGetTenantInvoices,
  mockGetInvoiceById,
  mockBuildPlatformInvoicePdf,
  mockRunScheduledBillingOperations,
  mockGetPlatformFinancialMetrics,
} = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockRequireOrgAdmin: vi.fn(),
  mockGetAdminActorFromRequest: vi.fn(),
  mockHasCapability: vi.fn(),
  mockRequireCapability: vi.fn(),
  mockGetTenantInvoices: vi.fn(),
  mockGetInvoiceById: vi.fn(),
  mockBuildPlatformInvoicePdf: vi.fn(),
  mockRunScheduledBillingOperations: vi.fn(),
  mockGetPlatformFinancialMetrics: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/org/rbac", () => ({ requireOrgAdmin: mockRequireOrgAdmin }));
vi.mock("@/lib/platform/auth/adminSession", () => ({
  getAdminActorFromRequest: mockGetAdminActorFromRequest,
}));
vi.mock("@/lib/platform/auth/adminRbac", () => ({
  hasCapability: mockHasCapability,
  requireCapability: mockRequireCapability,
  AdminForbiddenError: class AdminForbiddenError extends Error {},
}));
vi.mock("@/lib/platform/billing/invoiceService", () => ({
  getTenantInvoices: mockGetTenantInvoices,
  getInvoiceById: mockGetInvoiceById,
}));
vi.mock("@/lib/platform/billing/invoicePdf", () => ({
  buildPlatformInvoicePdf: mockBuildPlatformInvoicePdf,
}));
vi.mock("@/lib/platform/billing/scheduledWorker", () => ({
  runScheduledBillingOperations: mockRunScheduledBillingOperations,
}));
vi.mock("@/lib/platform/billing/analyticsService", () => ({
  getPlatformFinancialMetrics: mockGetPlatformFinancialMetrics,
}));

describe("Phase 4 — API Routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = "super_secret_cron_token_123";
  });

  describe("GET /api/platform/billing/invoices", () => {
    it("returns 401 if unauthenticated", async () => {
      mockAuth.mockResolvedValueOnce(null);
      const req = new NextRequest("http://localhost:3000/api/platform/billing/invoices");
      const res = await getInvoicesRoute(req);
      expect(res.status).toBe(401);
    });

    it("returns 403 if not org admin", async () => {
      mockAuth.mockResolvedValueOnce({ user: { id: "u1", tenantId: "acme-corp" } });
      mockRequireOrgAdmin.mockImplementationOnce(() => {
        throw new Error("Forbidden");
      });

      const req = new NextRequest("http://localhost:3000/api/platform/billing/invoices");
      const res = await getInvoicesRoute(req);
      expect(res.status).toBe(403);
    });

    it("returns paginated invoices for authorized org admin", async () => {
      mockAuth.mockResolvedValueOnce({ user: { id: "u1", tenantId: "acme-corp" } });
      mockRequireOrgAdmin.mockReturnValueOnce(undefined);
      mockGetTenantInvoices.mockResolvedValueOnce({
        invoices: [
          // Mongoose documents, as getTenantInvoices returns them.
          { invoiceNumber: "AUP-INV-2026-00001", amount: 7999, sellerDetails: { gstin: "29AABCA1234F1Z5" } },
          { invoiceNumber: "AUP-INV-2026-00002", amount: 7999, sellerDetails: { gstin: "CONFIGURED-GSTIN" } },
        ].map((d) => ({ ...d, toObject: () => d })),
        total: 2,
      });

      const req = new NextRequest("http://localhost:3000/api/platform/billing/invoices?page=1&limit=10");
      const res = await getInvoicesRoute(req);
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success).toBe(true);
      expect(json.data.length).toBe(2);
      // The customer list flags specimens the same way the PDF does.
      expect(json.data.map((i: { specimen: boolean }) => i.specimen)).toEqual([true, false]);
      expect(mockGetTenantInvoices).toHaveBeenCalledWith("acme-corp", { page: 1, limit: 10 });
    });
  });

  describe("GET /api/platform/billing/invoices/[id]/pdf", () => {
    it("returns 401 if customer session is unauthenticated and not admin", async () => {
      mockGetAdminActorFromRequest.mockResolvedValueOnce(null);
      mockAuth.mockResolvedValueOnce(null);

      const req = new NextRequest("http://localhost:3000/api/platform/billing/invoices/inv_1/pdf");
      const res = await getInvoicePdfRoute(req, { params: Promise.resolve({ id: "inv_1" }) });
      expect(res.status).toBe(401);
    });

    it("returns 404 if invoice not found or belongs to another tenant", async () => {
      mockGetAdminActorFromRequest.mockResolvedValueOnce(null);
      mockAuth.mockResolvedValueOnce({ user: { id: "u1", tenantId: "acme-corp" } });
      mockRequireOrgAdmin.mockReturnValueOnce(undefined);
      mockGetInvoiceById.mockResolvedValueOnce(null); // denied or missing

      const req = new NextRequest("http://localhost:3000/api/platform/billing/invoices/inv_foreign/pdf");
      const res = await getInvoicePdfRoute(req, { params: Promise.resolve({ id: "inv_foreign" }) });
      expect(res.status).toBe(404);
    });

    it("streams PDF buffer for authorized customer invoice", async () => {
      mockGetAdminActorFromRequest.mockResolvedValueOnce(null);
      mockAuth.mockResolvedValueOnce({ user: { id: "u1", tenantId: "acme-corp" } });
      mockRequireOrgAdmin.mockReturnValueOnce(undefined);

      const mockInvoice = {
        _id: "inv_1",
        invoiceNumber: "AUP-INV-2026-00001",
        tenantId: "acme-corp",
      };
      mockGetInvoiceById.mockResolvedValueOnce(mockInvoice);
      mockBuildPlatformInvoicePdf.mockResolvedValueOnce(new Uint8Array([37, 80, 68, 70, 45])); // "%PDF-"

      const req = new NextRequest("http://localhost:3000/api/platform/billing/invoices/inv_1/pdf");
      const res = await getInvoicePdfRoute(req, { params: Promise.resolve({ id: "inv_1" }) });

      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/pdf");
      expect(res.headers.get("content-disposition")).toContain("AUP-INV-2026-00001");
    });
  });

  describe("POST /api/platform/billing/cron/process-scheduled-changes", () => {
    it("returns 401 if cron secret is invalid or missing without admin actor", async () => {
      mockGetAdminActorFromRequest.mockResolvedValueOnce(null);
      const req = new NextRequest("http://localhost:3000/api/platform/billing/cron/process-scheduled-changes", {
        method: "POST",
        headers: { authorization: "Bearer invalid_secret" },
      });

      const res = await cronScheduledRoute(req);
      expect(res.status).toBe(401);
    });

    it("executes scheduled operations when valid Bearer cron secret is provided", async () => {
      mockRunScheduledBillingOperations.mockResolvedValueOnce({
        processedDowngrades: 2,
        expiredSubscriptions: 1,
        errors: [],
      });

      const req = new NextRequest("http://localhost:3000/api/platform/billing/cron/process-scheduled-changes", {
        method: "POST",
        headers: { authorization: "Bearer super_secret_cron_token_123" },
      });

      const res = await cronScheduledRoute(req);
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success).toBe(true);
      expect(json.data.processedDowngrades).toBe(2);
      expect(mockRunScheduledBillingOperations).toHaveBeenCalled();
    });
  });

  describe("GET /api/platform/billing/admin/analytics", () => {
    it("returns 401 if unauthenticated as platform admin", async () => {
      mockGetAdminActorFromRequest.mockResolvedValueOnce(null);
      const req = new NextRequest("http://localhost:3000/api/platform/billing/admin/analytics");
      const res = await getAdminAnalyticsRoute(req);
      expect(res.status).toBe(401);
    });

    it("returns 403 if admin lacks VIEW_BILLING capability", async () => {
      const { AdminForbiddenError } = await import("@/lib/platform/auth/adminRbac");
      mockGetAdminActorFromRequest.mockResolvedValueOnce({ id: "adm_1", role: "support" });
      mockRequireCapability.mockRejectedValueOnce(new AdminForbiddenError("view_billing" as any));

      const req = new NextRequest("http://localhost:3000/api/platform/billing/admin/analytics");
      const res = await getAdminAnalyticsRoute(req);
      expect(res.status).toBe(403);
    });

    it("returns financial metrics for authorized platform admin", async () => {
      mockGetAdminActorFromRequest.mockResolvedValueOnce({ id: "adm_1", role: "master_admin" });
      mockRequireCapability.mockResolvedValueOnce(undefined);
      mockGetPlatformFinancialMetrics.mockResolvedValueOnce({
        mrr: 15000,
        arr: 180000,
        collectedRevenue: 45000,
        activeSubscriptionsCount: 5,
      });

      const req = new NextRequest("http://localhost:3000/api/platform/billing/admin/analytics");
      const res = await getAdminAnalyticsRoute(req);
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success).toBe(true);
      expect(json.data.mrr).toBe(15000);
    });
  });
});
