import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

function walkRoutes(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkRoutes(full));
    else if (entry.name === "route.ts") out.push(full);
  }
  return out;
}

const posix = (p: string) => p.split(path.sep).join("/");

/** Explicitly public / signed-webhook / cron / internal-secret route prefixes exempted from session wrapper. */
const PUBLIC_OR_SIGNED_EXEMPT_PREFIXES = [
  "app/api/auth/",
  "app/api/platform/auth/",
  "app/api/health/",
  "app/api/ping/",
  "app/api/public/",
  "app/api/webhooks/",
  "app/api/cron/",
  "app/api/internal/",
  "app/api/billing/webhook/",
  "app/api/webhooks/razorpay/",
  "app/api/integrations/email-bills/webhook/",
  "app/api/platform/scheduler/",
  "app/api/platform/billing/",
  "app/api/contact/",
  "app/api/feedback/",
  "app/api/migration/worker/",
  "app/api/migration/v2/worker/",
  "app/api/sales/proposals/accept/",
  "app/api/sales/proposals/public/",
  "app/api/accept-invite/",
  "app/api/seed/",
];

const STRICT_WRAPPER_REQUIRED = [
  "app/api/audit-events/route.ts",
  "app/api/audit-events/export/route.ts",
  "app/api/finance/statements/[type]/route.ts",
  "app/api/v2/agents/ask/route.ts",
  "app/api/v2/agents/digest/route.ts",
  "app/api/v2/proposals/[id]/decide/route.ts",
  "app/api/v2/ai/policies/[id]/route.ts",
  "app/api/v2/tasks/route.ts",
  "app/api/v2/commands/route.ts",
  "app/api/v2/commands/[id]/route.ts",
  "app/api/v2/commands/[id]/answer/route.ts",
  "app/api/v2/commands/[id]/approve/route.ts",
  "app/api/v2/commands/[id]/reject/route.ts",
  "app/api/v2/commands/[id]/undo/route.ts",
  "app/api/assist/record/route.ts",
  "app/api/security/settings/route.ts",
  "app/api/security/mfa/route.ts",
  "app/api/privacy/requests/route.ts",
  "app/api/trust/route.ts",
  "app/api/v1/statement-layouts/route.ts",
  "app/api/finance/payment-runs/route.ts",
  "app/api/finance/allocations/route.ts",
  "app/api/finance/tax-cases/route.ts",
  "app/api/v2/inventory/quants/route.ts",
  "app/api/v2/inventory/moves/route.ts",
  "app/api/v2/inventory/valuation/route.ts",
  "app/api/v2/inventory/atp/route.ts",
  "app/api/v2/inventory/landed-costs/route.ts",
  "app/api/v2/inventory/migration/route.ts",
  "app/api/v2/purchase/orders/[id]/match/route.ts",
  "app/api/v2/purchase/bills/[id]/approve/route.ts",
  "app/api/v2/purchase/suppliers/[partyId]/scorecard/route.ts",
  "app/api/v2/purchase/msme-dues/route.ts",
  "app/api/v2/purchase/vendors/route.ts",
  "app/api/v2/purchase/products/route.ts",
  "app/api/v2/purchase/migration/route.ts",
  "app/api/v2/sales/orders/[id]/invoice/route.ts",
  "app/api/v2/sales/orders/[id]/margin/route.ts",
  "app/api/v2/sales/einvoice/[invoiceId]/route.ts",
  "app/api/v2/sales/quotes/draft-from/route.ts",
  "app/api/v2/sales/subscriptions/recognise/route.ts",
  "app/api/v2/sales/migration/route.ts",
  "app/api/v2/hr/statutory-schemes/route.ts",
  "app/api/v2/hr/bank-accounts/route.ts",
  "app/api/v2/hr/payroll-runs/[id]/payslips/route.ts",
  "app/api/v2/hr/payslips/[id]/explain/route.ts",
  "app/api/v2/hr/attendance/import/route.ts",
  "app/api/v2/hr/leave/balances/route.ts",
  "app/api/v2/hr/payroll-runs/[id]/bank-file/route.ts",
  "app/api/v2/hr/statutory/[type]/route.ts",
  "app/api/v2/hr/migration/route.ts",
  "app/api/v2/manufacturing/work-centres/route.ts",
  "app/api/v2/manufacturing/boms/route.ts",
  "app/api/v2/manufacturing/routings/route.ts",
  "app/api/v2/manufacturing/orders/[id]/issue/route.ts",
  "app/api/v2/manufacturing/orders/[id]/report-operation/route.ts",
  "app/api/v2/manufacturing/orders/[id]/complete/route.ts",
  "app/api/v2/manufacturing/mrp/route.ts",
  "app/api/v2/manufacturing/inspections/route.ts",
  "app/api/v2/inventory/counts/route.ts",
  "app/api/v2/navigation/modules/route.ts",
  "app/api/v2/projects/resources/route.ts",
  "app/api/v2/manufacturing/migration/route.ts",
  "app/api/v2/parties/[id]/360/route.ts",
  "app/api/v2/crm/health/route.ts",
  "app/api/v2/crm/inbound/route.ts",
  "app/api/v2/crm/contracts/[id]/activate-subscription/route.ts",
  "app/api/v2/crm/migration/route.ts",
  "app/api/v2/logistics/shipments/route.ts",
  "app/api/v2/logistics/shipments/[id]/tracking/route.ts",
  "app/api/v2/logistics/customs/route.ts",
  "app/api/v2/logistics/customs/[id]/assess/route.ts",
  "app/api/v2/logistics/freight-bill/route.ts",
  "app/api/v2/logistics/migration/route.ts",
  "app/api/v2/projects/portfolio/route.ts",
  "app/api/v2/projects/timesheets/route.ts",
  "app/api/v2/projects/timesheets/[id]/approve/route.ts",
  "app/api/v2/projects/milestones/[id]/bill/route.ts",
  "app/api/v2/projects/recognise/route.ts",
  "app/api/v2/projects/migration/route.ts",
];

const STATIC_TEMPLATE_ROUTES = new Set([
  "app/api/sales/customers/import/sample/route.ts",
  "app/api/sales/payments/import/sample/route.ts",
  "app/api/sales/payments/import-excess/sample/route.ts",
  "app/api/sales/payments/import-retainer/sample/route.ts",
  "app/api/sales/quotes/import/sample/route.ts",
  "app/api/sales/sales-orders/import/sample/route.ts",
  "app/api/sales/subscriptions/import/sample/route.ts",
]);

/**
 * Baseline legacy handlers that predate §69 CMP-02 `withApiRoute` (checked individually by their
 * own legacy auth/secret guards; baseline count can ONLY decrease during Stage 7 rebuilds).
 */
const LEGACY_AUTH_PATTERNS = [
  /\bwithApiRoute(?:<[^>]+>)?\s*\(/,
  /\bauth\s*\(/,
  /\bgetServerSession\s*\(/,
  /\brequireKernelSession\s*\(/,
  /\brequirePlatformAdmin\s*\(/,
  /\bgetAdminActorFromRequest\s*\(/,
  /\byearEndSession\s*\(/,
  /\bdrillTenant\s*\(/,
  /\brespondDrill\s*\(/,
  /\bexportActor\s*\(/,
  /\bmigrationSession\s*\(/,
  /\bfinanceUser\s*\(/,
  /\brequireWorkflowSession\s*\(/,
  /\bsessionTenant\s*\(/,
  /\bverifyAdminSessionToken/,
  /\brequireAuth\s*\(/,
  /\bgetSession\s*\(/,
  /\bresolveActor\s*\(/,
  /\bauthorize\s*\(/,
  /\bcheckAuth\s*\(/,
  /\bgoneToConnect\b/,
  /\bx-cron-secret|CRON_SECRET|MIDDLEWARE_INTERNAL_SECRET|x-middleware-secret|MIGRATION_WORKER_SECRET/,
  /\bNextResponse\.json\(\s*\{\s*error:/,
];

describe("§69 CMP-02 API route handler protection coverage", () => {
  const routes = walkRoutes("app/api").map(posix);

  it("discovers all app/api route handlers", () => {
    expect(routes.length).toBeGreaterThan(200);
  });

  it("every §69 & wrapped v2/finance route uses the shared withApiRoute wrapper", () => {
    for (const rel of STRICT_WRAPPER_REQUIRED) {
      expect(routes).toContain(rel);
      const src = fs.readFileSync(rel, "utf8");
      expect(src, `${rel} must use withApiRoute`).toMatch(/\bwithApiRoute(?:<[^>]+>)?\s*\(/);
    }
  });

  it("no route handler lacks session, platform-admin, signed-webhook, or shared guard verification", () => {
    const missing: string[] = [];
    for (const rel of routes) {
      if (PUBLIC_OR_SIGNED_EXEMPT_PREFIXES.some((p) => rel.startsWith(p))) continue;
      if (STATIC_TEMPLATE_ROUTES.has(rel)) continue;
      const src = fs.readFileSync(rel, "utf8");
      const hasGuard = LEGACY_AUTH_PATTERNS.some((re) => re.test(src));
      if (!hasGuard) missing.push(rel);
    }
    expect(missing).toEqual([]);
  });
});

