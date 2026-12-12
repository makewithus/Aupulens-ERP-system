/**
 * Central configuration and Edge-safe route guards for the public guided demo
 * mode (`NEXT_PUBLIC_DEMO_MODE=true`).
 *
 * Keep this file strictly free of Node.js or Mongoose imports so it can be
 * imported safely from both Next.js Edge middleware and Client Components.
 */

export function isDemoMode(): boolean {
  return process.env.NEXT_PUBLIC_DEMO_MODE === "true";
}

export const DEMO_TENANT_ID = "default-tenant";

export const DEMO_USER_EMAIL =
  process.env.DEMO_USER_EMAIL || "demo@kaveriprecision.in";

export const DEMO_USER_PASSWORD =
  process.env.DEMO_USER_PASSWORD || "KaveriDemo@2026";

export const DEMO_COMPANY_META = {
  name: "Kaveri Precision Industries Pvt Ltd",
  shortName: "Kaveri Precision",
  city: "Coimbatore, Tamil Nadu",
  gstin: "33AAKCK7342M1Z5",
  industry: "Precision machined components",
  currency: "INR",
  fiscalYearNote: "FY 2024–26 (24 months · Rs 7.44 Cr FY25–26 revenue)",
  bannerText: "Demo company. Data resets nightly.",
  waitlistUrl:
    process.env.NEXT_PUBLIC_DEMO_WAITLIST_URL || "https://aupulens.in/#waitlist",
  deckUrl:
    process.env.NEXT_PUBLIC_DEMO_DECK_URL || "https://aupulens.in/#deck",
} as const;

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function normalizePath(pathname: string): string {
  const lower = pathname.toLowerCase();
  return lower.length > 1 && lower.endsWith("/") ? lower.slice(0, -1) : lower;
}

function matchesPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * Returns true when an incoming request must be refused with HTTP 403 in
 * public demo mode (`{ error: "Not available in the demo" }`).
 */
export function isDemoBlockedRequest(
  pathname: string,
  method: string,
  search: string = "",
): boolean {
  if (!isDemoMode()) return false;

  const path = normalizePath(pathname);
  const upperMethod = method.toUpperCase();
  const isWrite = WRITE_METHODS.has(upperMethod);

  // Never block NextAuth core session/signin/signout/csrf handlers
  if (
    matchesPrefix(path, "/api/auth/callback") ||
    path === "/api/auth/session" ||
    path === "/api/auth/csrf" ||
    path === "/api/auth/providers" ||
    path === "/api/auth/signin" ||
    path === "/api/auth/signout"
  ) {
    return false;
  }

  // 1. Signup, register, onboarding and password reset pages/endpoints
  if (
    matchesPrefix(path, "/register") ||
    matchesPrefix(path, "/onboarding") ||
    matchesPrefix(path, "/auth/forgot-password") ||
    matchesPrefix(path, "/auth/reset-password") ||
    matchesPrefix(path, "/auth/master") ||
    matchesPrefix(path, "/api/auth/register") ||
    matchesPrefix(path, "/api/auth/password-reset") ||
    matchesPrefix(path, "/api/profile/password")
  ) {
    return true;
  }

  // 2. Organization creation, member invites, platform and master-admin
  if (
    matchesPrefix(path, "/api/auth/org") ||
    matchesPrefix(path, "/platform") ||
    matchesPrefix(path, "/master-admin") ||
    matchesPrefix(path, "/api/platform") ||
    matchesPrefix(path, "/api/master-admin")
  ) {
    return true;
  }

  // 3. Billing & payment administration
  if (matchesPrefix(path, "/admin/billing") || matchesPrefix(path, "/api/billing")) {
    return true;
  }

  // 4. Bulk deletes, crons, and database reset / migration endpoints
  if (path.endsWith("/bulk") || path.includes("/bulk/")) {
    return true;
  }
  if (search) {
    const cleanSearch = search.startsWith("?") ? search.slice(1) : search;
    const params = new URLSearchParams(cleanSearch);
    if (params.get("bulk") === "true") {
      return true;
    }
  }
  if (matchesPrefix(path, "/api/cron") || (matchesPrefix(path, "/api/migration") && isWrite)) {
    return true;
  }

  // 5. External sends, OAuth / integration connects, and GST / e-invoice filings
  if (
    matchesPrefix(path, "/api/public/integrations/webhooks") ||
    matchesPrefix(path, "/api/finance/accounting/bank-feed-providers/connect") ||
    matchesPrefix(path, "/api/sales/e-invoices/gsp/connect") ||
    matchesPrefix(path, "/api/sales/e-invoices/gsp/disconnect")
  ) {
    return true;
  }
  if (
    isWrite &&
    (matchesPrefix(path, "/api/integrations") ||
      matchesPrefix(path, "/api/crm/integrations") ||
      matchesPrefix(path, "/api/sales/online-payment-gateways") ||
      matchesPrefix(path, "/api/sales/e-invoices") ||
      (matchesPrefix(path, "/api/sales/invoices") && path.endsWith("/share-link")) ||
      (matchesPrefix(path, "/api/crm/quotes") && path.endsWith("/send")) ||
      path === "/api/finance/gst")
  ) {
    return true;
  }

  // 6. Account settings, role edits, org settings, and policy writes
  if (
    isWrite &&
    (matchesPrefix(path, "/api/users") ||
      matchesPrefix(path, "/api/profile") ||
      matchesPrefix(path, "/api/admin/org-settings") ||
      matchesPrefix(path, "/api/admin/entitlements") ||
      matchesPrefix(path, "/api/admin/fix-accounting") ||
      matchesPrefix(path, "/api/finance/accounting/settings") ||
      matchesPrefix(path, "/api/sales/document-settings") ||
      matchesPrefix(path, "/api/sales/document-prefixes") ||
      matchesPrefix(path, "/api/sales/document-notes") ||
      matchesPrefix(path, "/api/sales/dunning-rules") ||
      matchesPrefix(path, "/api/sales/subscription-webhooks") ||
      matchesPrefix(path, "/api/sales/reminders") ||
      matchesPrefix(path, "/api/crm/approval-policies") ||
      matchesPrefix(path, "/api/finance/ai-operations/policy"))
  ) {
    return true;
  }

  return false;
}
