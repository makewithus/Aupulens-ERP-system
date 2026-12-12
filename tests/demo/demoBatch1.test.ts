import { describe, it, expect, afterEach } from "vitest";
import {
  isDemoMode,
  isDemoBlockedRequest,
  DEMO_TENANT_ID,
} from "@/lib/demo/config";
import {
  assertSafeDemoMongoTarget,
  isSafeDemoDatabaseName,
} from "@/lib/demo/loadKaveriDataset";

const originalDemoEnv = process.env.NEXT_PUBLIC_DEMO_MODE;

afterEach(() => {
  if (originalDemoEnv === undefined) {
    delete process.env.NEXT_PUBLIC_DEMO_MODE;
  } else {
    process.env.NEXT_PUBLIC_DEMO_MODE = originalDemoEnv;
  }
});

describe("Demo mode config and guardrails", () => {
  it("is disabled unless NEXT_PUBLIC_DEMO_MODE=true", () => {
    delete process.env.NEXT_PUBLIC_DEMO_MODE;
    expect(isDemoMode()).toBe(false);
    expect(isDemoBlockedRequest("/api/auth/register", "POST")).toBe(false);
    expect(isDemoBlockedRequest("/platform", "GET")).toBe(false);

    process.env.NEXT_PUBLIC_DEMO_MODE = "false";
    expect(isDemoMode()).toBe(false);

    process.env.NEXT_PUBLIC_DEMO_MODE = "true";
    expect(isDemoMode()).toBe(true);
    expect(DEMO_TENANT_ID).toBe("default-tenant");
  });

  it("blocks signup, onboarding, password resets, platform, billing, integrations writes, external sends, and bulk operations", () => {
    process.env.NEXT_PUBLIC_DEMO_MODE = "true";

    const blockedCases: Array<[string, string, string?]> = [
      ["/register", "GET"],
      ["/onboarding/signup", "GET"],
      ["/auth/forgot-password", "GET"],
      ["/auth/reset-password", "GET"],
      ["/auth/master", "GET"],
      ["/api/auth/register", "POST"],
      ["/api/auth/password-reset/request", "POST"],
      ["/api/profile/password", "PUT"],
      ["/api/auth/org/create", "POST"],
      ["/api/auth/org/invite", "POST"],
      ["/platform", "GET"],
      ["/platform/organizations", "GET"],
      ["/master-admin", "GET"],
      ["/api/platform/organizations", "GET"],
      ["/api/platform/billing/checkout/create-order", "POST"],
      ["/api/master-admin/tenants", "GET"],
      ["/admin/billing", "GET"],
      ["/api/billing/history", "GET"],
      ["/api/users/123", "PATCH"],
      ["/api/users", "POST"],
      ["/api/admin/org-settings", "PUT"],
      ["/api/integrations/connections", "POST"],
      ["/api/finance/accounting/bank-feed-providers/connect", "POST"],
      ["/api/sales/e-invoices/gsp/connect", "POST"],
      ["/api/sales/e-invoices/inv1/generate", "POST"],
      ["/api/sales/invoices/inv1/share-link", "POST"],
      ["/api/crm/quotes/q1/send", "POST"],
      ["/api/finance/gst", "POST"],
      ["/api/crm/bulk", "DELETE"],
      ["/api/crm/tasks/bulk", "POST"],
      ["/api/sales/invoices/123", "DELETE", "?bulk=true"],
      ["/api/cron/ai/runtime-sweep", "POST"],
    ];

    for (const [path, method, search] of blockedCases) {
      expect(
        isDemoBlockedRequest(path, method, search || ""),
        `Expected ${method} ${path}${search || ""} to be blocked`,
      ).toBe(true);
    }
  });

  it("allows NextAuth sign-in/session and normal ERP workspace workflows", () => {
    process.env.NEXT_PUBLIC_DEMO_MODE = "true";

    const allowedCases: Array<[string, string, string?]> = [
      ["/", "GET"],
      ["/finance", "GET"],
      ["/finance/summary", "GET"],
      ["/finance/reports", "GET"],
      ["/api/auth/session", "GET"],
      ["/api/auth/csrf", "GET"],
      ["/api/auth/callback/credentials", "POST"],
      ["/api/auth/signout", "POST"],
      ["/api/finance/summary", "GET"],
      ["/api/finance/reports/trial-balance", "GET"],
      ["/api/finance/reports/p-l", "GET"],
      ["/api/finance/bank/reconcile", "POST"],
      ["/api/finance/ai-operations/attention/123", "PATCH"],
      ["/api/finance/ai-assistant", "POST"],
      ["/api/ai/command", "POST"],
      ["/api/sales/invoices", "GET"],
      ["/api/users", "GET"],
      ["/api/integrations/connections", "GET"],
    ];

    for (const [path, method, search] of allowedCases) {
      expect(
        isDemoBlockedRequest(path, method, search || ""),
        `Expected ${method} ${path}${search || ""} to be allowed`,
      ).toBe(false);
    }
  });

  it("refuses unsafe database names or protected production URIs in demo loader", () => {
    expect(isSafeDemoDatabaseName("aupulens_demo")).toBe(true);
    expect(isSafeDemoDatabaseName("aupulens_test_demo")).toBe(true);
    expect(isSafeDemoDatabaseName("aupulens_prod")).toBe(false);

    expect(() =>
      assertSafeDemoMongoTarget("mongodb+srv://u:p@aupulens-erp.uchpvpd.mongodb.net/aupulens_demo", "aupulens_demo"),
    ).toThrow(/production cluster/);

    expect(() =>
      assertSafeDemoMongoTarget("mongodb+srv://u:p@aupulens-erp.yliw2l1.mongodb.net/aupulens_demo", "aupulens_demo"),
    ).toThrow(/production cluster/);

    expect(() =>
      assertSafeDemoMongoTarget("mongodb://127.0.0.1:27017/Aupulens-erp", "Aupulens-erp"),
    ).toThrow(/non-demo database/);
  });
});

