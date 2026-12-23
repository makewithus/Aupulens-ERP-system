/**
 * RBAC-01 (Phase 2, 2026-11-15): Migration Center, Integrations, Document Intelligence and Studio are admin tools.
 * Runs the real middleware (NextAuth wrapper mocked to pass the session through); no DB, no network for refusals.
 */
import { describe, it, expect, vi, beforeAll } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ default: () => ({ auth: (handler: any) => handler }) }));
vi.mock("../../auth.config", () => ({ authConfig: {} }));

let middleware: (req: any) => Promise<Response>;
const call = (path: string, role: string, method = "POST") => {
  const req: any = new NextRequest(`http://localhost${path}`, { method });
  req.auth = { user: { id: "u1", role, tenantId: "tenant-rbac" } };
  return middleware(req);
};

const ADMIN_TOOL_APIS = [
  "/api/migration/jobs/abc/execute",
  "/api/migration/jobs/abc/rollback",
  "/api/migration/batches",
  "/api/integrations/connections",
  "/api/document-intelligence/abc/confirm",
  "/api/studio/workflows/abc/run",
];

describe("admin tools are refused to non-admin roles (RBAC-01)", () => {
  beforeAll(async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 }))); // org-tier lookup for allowed requests
    middleware = (await import("../../middleware")).default as any;
  });

  for (const role of ["finance", "sales", "crm", "inventory", "manufacturing", "hr", "project"]) {
    it(`${role}: every admin-tool API returns 403`, async () => {
      for (const path of ADMIN_TOOL_APIS) expect((await call(path, role)).status, path).toBe(403);
    });
  }

  it("non-admin page visits are redirected away, not rendered", async () => {
    for (const page of ["/migration", "/integrations", "/document-intelligence", "/studio"]) {
      const res = await call(page, "hr", "GET");
      expect(res.status, page).toBe(307);
      expect(new URL(res.headers.get("location")!).pathname).not.toBe(page);
    }
  });

  it("admin and master-admin are not refused by this gate", async () => {
    for (const role of ["admin", "master-admin"]) {
      for (const path of ADMIN_TOOL_APIS) expect((await call(path, role)).status, `${role} ${path}`).not.toBe(403);
    }
  });

  it("similarly named paths outside the tools are untouched (CRM integrations, public webhooks)", async () => {
    expect((await call("/api/crm/integrations", "crm", "GET")).status).not.toBe(403);
    expect((await call("/api/public/integrations/webhooks/x/y", "crm")).status).not.toBe(403);
  });

  it("F47: finance reaches payroll, and nothing else in HR", async () => {
    for (const path of ["/hr/payroll", "/api/hr/payroll", "/api/hr/payroll/abc"]) {
      const res = await call(path, "finance", "GET");
      expect(res.status, path).not.toBe(403);
      expect(res.status, path).not.toBe(307);
      expect((await call(path, "sales", "GET")).status, path).not.toBe(200);
    }
    for (const path of ["/api/hr/employees", "/api/hr/payroll-export", "/api/hr"]) expect((await call(path, "finance")).status, path).toBe(403);
  });
});
