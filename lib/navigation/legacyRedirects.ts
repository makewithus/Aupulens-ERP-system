/**
 * COA-10 (PRD §67.6, owner 2026-12-09: redirect only, old page code kept): the old Finance pages send people to the
 * new screens. Read by next.config.ts `redirects()`. Temporary (307) so the old pages can come back if needed.
 */
export const LEGACY_FINANCE_REDIRECTS: Array<{ source: string; destination: string }> = [
  { source: "/finance/accounting/chart-of-accounts", destination: "/finance/accounting/accounts" },
  { source: "/finance/accounting/chart-of-accounts/account-types", destination: "/finance/accounting/accounts" },
  { source: "/finance/accounting/chart-of-accounts/bulk-update", destination: "/finance/accounting/accounts" },
  { source: "/finance/accounting/profit-loss", destination: "/finance/accounting/statements/pl" },
  { source: "/finance/accounting/balance-sheet", destination: "/finance/accounting/statements/bs" },
  { source: "/finance/accounting/trial-balance", destination: "/finance/accounting/statements/tb" },
];

/**
 * INT-14 (PRD §64.12): the old payment-gateway settings and CRM integration pages fold into Aupulens Connect.
 * Read by next.config.ts with the finance list; temporary (307) like those.
 */
export const LEGACY_CONNECT_REDIRECTS: Array<{ source: string; destination: string }> = [
  { source: "/sales/payments/online-payment-settings", destination: "/integrations" },
  { source: "/crm/integrations", destination: "/integrations" },
];

/**
 * NAV-04: old pages whose content already lives on another page. Every other old URL still opens its own page,
 * now a tab or a search result, because it holds records or tools the new item does not repeat.
 */
export const LEGACY_MENU_REDIRECTS: Array<{ source: string; destination: string }> = [
  { source: "/sales/orders", destination: "/sales/sales-orders" },
  { source: "/inventory/summary", destination: "/inventory/dashboard" },
  { source: "/crm/approvals", destination: "/inbox" },
];

/**
 * AIN-05 / AC-UPG-006 (Stage 6 §61): retires standalone `/finance/ai-operations`,
 * `/finance/ai-assistant`, and `/finance/ai-copilot` via temporary 307 redirects
 * into the AI-native Finance workspace (`/inbox`, Today, Close Cockpit, AI Policies, Statements).
 */
export const LEGACY_AI_OPERATIONS_REDIRECTS: Array<{
  source: string;
  destination: string;
  has?: Array<{ type: "query"; key: string; value?: string }>;
}> = [
  {
    source: "/finance/ai-assistant",
    destination: "/finance/today",
  },
  {
    source: "/finance/ai-copilot",
    destination: "/inbox",
  },
  {
    source: "/finance/ai-operations",
    has: [{ type: "query", key: "tab", value: "close" }],
    destination: "/finance/accounting/period-closing",
  },
  {
    source: "/finance/ai-operations",
    has: [{ type: "query", key: "tab", value: "policy" }],
    destination: "/admin/ai-policies",
  },
  {
    source: "/finance/ai-operations",
    has: [{ type: "query", key: "tab", value: "statements" }],
    destination: "/finance/accounting/statements/pl",
  },
  {
    source: "/finance/ai-operations",
    destination: "/inbox",
  },
];

/** Where Finance opens from the top bar (§67.6: Today, not the chart). */
export const FINANCE_LANDING = "/finance/today";

/** AC-UPG-001: When the upgrade flags (`nativeNav`) are active, Accountants land on the Work Queue (`/finance/today`). */
export function resolvePostSignInTarget(defaultTarget: string, role?: string | null, nativeNav?: boolean): string {
  if (nativeNav && String(role ?? "").toLowerCase() === "finance") {
    return FINANCE_LANDING;
  }
  return defaultTarget;
}
