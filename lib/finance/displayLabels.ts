/**
 * Stage 6 NAV-002 / AC-UPG-006: Plain-language presentation helpers for business owners (L0) vs
 * accountants (L1+). Business owners see plain names on Overview, Work Items, and Transactions
 * while raw GL numeric account codes remain available inside Chart of Accounts / Accountant views.
 */

export function isBusinessOwnerL0Role(role?: string | null): boolean {
  return String(role ?? "").toLowerCase() === "admin";
}

export function stripLeadingAccountCode(value: string): string {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return "Account";
  if (/^\d{4,6}$/.test(trimmed)) return "Ledger account";
  const withoutPrefix = trimmed.replace(/^\d{4,6}\s*(?:[·:\-–—]\s*|\s+)/, "").trim();
  if (withoutPrefix) return withoutPrefix;
  return trimmed;
}

export function formatAccountForDisplay(
  line: { account?: string; accountName?: string },
  options: { hideAccountCodes?: boolean } = {},
): string {
  const rawName = line.accountName?.trim();
  const rawAccount = line.account?.trim();
  if (options.hideAccountCodes) {
    if (rawName) return stripLeadingAccountCode(rawName);
    if (rawAccount) return stripLeadingAccountCode(rawAccount);
    return "Account";
  }
  return rawName || rawAccount || "—";
}

