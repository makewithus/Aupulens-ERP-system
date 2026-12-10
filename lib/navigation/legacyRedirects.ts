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

/** Where Finance opens from the top bar (§67.6: Today, not the chart). */
export const FINANCE_LANDING = "/finance/today";
