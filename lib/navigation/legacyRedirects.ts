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

/** Where Finance opens from the top bar (§67.6: Today, not the chart). */
export const FINANCE_LANDING = "/finance/today";
