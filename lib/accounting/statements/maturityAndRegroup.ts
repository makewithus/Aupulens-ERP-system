/**
 * §67.11.3 / §67.11.4 (COA-13 & COA-14): Reporting-date presentation transforms
 * - Per-item Current vs Non-Current split based on due date & operating cycle (no journal written)
 * - Wrong-side balance regrouping per party/account without netting (advances, overdraft, net current tax)
 * - Intercompany pair matching verification before consolidation (AT-36)
 */
import { getAccountClass, type AccountClassId } from "@/lib/accounting/classes/registry";

export interface OpenMaturityItem {
  id: string;
  accountId: string;
  classId: AccountClassId;
  partyId?: string | null;
  docRef?: string;
  dueDate?: Date | string | null;
  /** Signed paise on normal side (positive = asset/liability magnitude on normal side). */
  amountMinor: number;
}

export interface MaturitySplitBucket {
  currentMinor: number;
  nonCurrentMinor: number;
  missingDueDateCount: number;
  currentItems: Array<OpenMaturityItem & { classification: "current"; missingDueDate: boolean }>;
  nonCurrentItems: Array<OpenMaturityItem & { classification: "non_current" }>;
}

/** Add `months` calendar months safely to a YYYY-MM-DD or Date in UTC. */
function addMonthsUtc(base: Date, months: number): Date {
  const y = base.getUTCFullYear();
  const m = base.getUTCMonth();
  const d = base.getUTCDate();
  const target = new Date(Date.UTC(y, m + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target;
}

function toUtcDate(value: Date | string): Date {
  if (value instanceof Date) return value;
  const s = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return new Date(`${s}T00:00:00Z`);
  return new Date(s);
}

/**
 * §67.11.3 / COA-13 (AT-32): Splits open items at the reporting date (`asOf`) into Current (<= operating cycle /
 * 12 months) vs Non-current (> horizon), preserving full item-level drill provenance.
 * Items lacking a due date default to Current and increment `missingDueDateCount` so they are flagged once.
 */
export function splitOpenItemsByMaturity(input: {
  items: OpenMaturityItem[];
  asOf: Date | string;
  operatingCycleMonths?: number;
}): MaturitySplitBucket {
  const horizonMonths = Math.max(12, Math.trunc(input.operatingCycleMonths ?? 12));
  const asOfDate = toUtcDate(input.asOf);
  const cutoff = addMonthsUtc(asOfDate, horizonMonths);

  const currentItems: MaturitySplitBucket["currentItems"] = [];
  const nonCurrentItems: MaturitySplitBucket["nonCurrentItems"] = [];
  let currentMinor = 0;
  let nonCurrentMinor = 0;
  let missingDueDateCount = 0;

  for (const item of input.items) {
    if (!Number.isSafeInteger(item.amountMinor)) {
      throw new Error(`Open item ${item.id} amountMinor must be integer paise.`);
    }
    if (item.amountMinor === 0) continue;

    // §67.11.3: Capital advances are always non-current regardless of date.
    const cls = getAccountClass(item.classId);
    if (!cls || cls.defaultTerm === "NON_CURRENT") {
      nonCurrentMinor += item.amountMinor;
      nonCurrentItems.push({ ...item, classification: "non_current" });
      continue;
    }
    if (cls.defaultTerm === "CURRENT") {
      currentMinor += item.amountMinor;
      currentItems.push({ ...item, classification: "current", missingDueDate: false });
      continue;
    }

    if (!item.dueDate) {
      missingDueDateCount += 1;
      currentMinor += item.amountMinor;
      currentItems.push({ ...item, classification: "current", missingDueDate: true });
      continue;
    }

    const due = toUtcDate(item.dueDate);
    if (Number.isNaN(due.getTime())) {
      missingDueDateCount += 1;
      currentMinor += item.amountMinor;
      currentItems.push({ ...item, classification: "current", missingDueDate: true });
      continue;
    }

    if (due.getTime() <= cutoff.getTime()) {
      currentMinor += item.amountMinor;
      currentItems.push({ ...item, classification: "current", missingDueDate: false });
    } else {
      nonCurrentMinor += item.amountMinor;
      nonCurrentItems.push({ ...item, classification: "non_current" });
    }
  }

  return { currentMinor, nonCurrentMinor, missingDueDateCount, currentItems, nonCurrentItems };
}

export interface PartyLedgerBalanceInput {
  accountId: string;
  classId: AccountClassId;
  partyId: string;
  partyName?: string;
  /** Signed debit-positive closing balance in paise (debit - credit). */
  balanceMinor: number;
}

export interface RegroupedWrongSideEntry {
  fromClass: AccountClassId;
  accountId: string;
  partyId?: string;
  partyName?: string;
  /** Debit-positive paise moved to target presentation line. */
  amountMinor: number;
  targetLine: "advances_to_suppliers" | "advances_from_customers" | "short_term_borrowings" | "current_tax_asset" | "current_tax_liability";
  reason: string;
  softRuleCode?: "SUPPLIER_DEBIT_BALANCE" | "CUSTOMER_CREDIT_BALANCE" | "BANK_OVERDRAFT";
}

export interface WrongSideRegroupSummary {
  /** Adjusted normal-side totals per class after extracting wrong-side party/account balances (debit-positive paise). */
  normalTotalsByClass: Partial<Record<AccountClassId, number>>;
  regrouped: RegroupedWrongSideEntry[];
  softWarnings: Array<{ code: string; message: string; partyId?: string; accountId: string; amountMinor: number }>;
}

/**
 * §67.11.4 / COA-14 (AT-33): Checks each party/account individually at the reporting date.
 * - Supplier (trade_payable / capital_creditor) with a debit balance (minor > 0) moves to Advances to suppliers (Other current assets), never netted.
 * - Customer (trade_receivable) with a credit balance (minor < 0) moves to Advances from customers (Other current liabilities), never netted.
 * - Bank with a credit balance (minor < 0) moves to Short-term borrowings (overdraft).
 * - Advance tax vs current_tax provision (same assessment year) net only with each other into current_tax_asset or current_tax_liability.
 */
export function regroupWrongSideBalances(input: {
  partyBalances: PartyLedgerBalanceInput[];
  accountBalances?: Array<{ accountId: string; classId: AccountClassId; balanceMinor: number; sameAssessmentYear?: boolean }>;
}): WrongSideRegroupSummary {
  const normalTotalsByClass: Partial<Record<AccountClassId, number>> = {};
  const regrouped: RegroupedWrongSideEntry[] = [];
  const softWarnings: WrongSideRegroupSummary["softWarnings"] = [];

  const addNormal = (cls: AccountClassId, minor: number) => {
    normalTotalsByClass[cls] = (normalTotalsByClass[cls] ?? 0) + minor;
  };

  for (const row of input.partyBalances) {
    if (row.balanceMinor === 0) continue;
    if ((row.classId === "trade_payable" || row.classId === "capital_creditor") && row.balanceMinor > 0) {
      regrouped.push({
        fromClass: row.classId,
        accountId: row.accountId,
        partyId: row.partyId,
        partyName: row.partyName,
        amountMinor: row.balanceMinor,
        targetLine: "advances_to_suppliers",
        reason: "Supplier debit balance regrouped as Advances to suppliers (Other current assets) without netting.",
        softRuleCode: "SUPPLIER_DEBIT_BALANCE",
      });
      softWarnings.push({
        code: "SUPPLIER_DEBIT_BALANCE",
        message: `Supplier ${row.partyName || row.partyId} has a debit balance; verify for duplicate or advance payment.`,
        partyId: row.partyId,
        accountId: row.accountId,
        amountMinor: row.balanceMinor,
      });
    } else if (row.classId === "trade_receivable" && row.balanceMinor < 0) {
      regrouped.push({
        fromClass: row.classId,
        accountId: row.accountId,
        partyId: row.partyId,
        partyName: row.partyName,
        amountMinor: row.balanceMinor,
        targetLine: "advances_from_customers",
        reason: "Customer credit balance regrouped as Advances from customers (Other current liabilities) without netting.",
        softRuleCode: "CUSTOMER_CREDIT_BALANCE",
      });
    } else {
      addNormal(row.classId, row.balanceMinor);
    }
  }

  let sameAyTaxNetMinor = 0;
  let sameAyTaxAccountId = "";
  for (const acc of input.accountBalances ?? []) {
    if (acc.balanceMinor === 0) continue;
    if (acc.classId === "bank" && acc.balanceMinor < 0) {
      regrouped.push({
        fromClass: "bank",
        accountId: acc.accountId,
        amountMinor: acc.balanceMinor,
        targetLine: "short_term_borrowings",
        reason: "Overdrawn bank balance regrouped to Short-term borrowings.",
        softRuleCode: "BANK_OVERDRAFT",
      });
    } else if (acc.classId === "current_tax" && acc.sameAssessmentYear !== false) {
      sameAyTaxNetMinor += acc.balanceMinor;
      if (!sameAyTaxAccountId) sameAyTaxAccountId = acc.accountId;
    } else {
      addNormal(acc.classId, acc.balanceMinor);
    }
  }

  if (sameAyTaxNetMinor !== 0 && sameAyTaxAccountId) {
    regrouped.push({
      fromClass: "current_tax",
      accountId: sameAyTaxAccountId,
      amountMinor: sameAyTaxNetMinor,
      targetLine: sameAyTaxNetMinor > 0 ? "current_tax_asset" : "current_tax_liability",
      reason: "Advance tax and income-tax provision for the same assessment year presented net.",
    });
  }

  return { normalTotalsByClass, regrouped, softWarnings };
}

export interface IntercompanyBalancePair {
  entityA: string;
  entityB: string;
  /** Debit-positive paise on entity A books. */
  entityABalanceMinor: number;
  /** Debit-positive paise on entity B books (must equal -entityABalanceMinor to eliminate cleanly). */
  entityBBalanceMinor: number;
}

/** §67.11.6 / AT-36: Intercompany balances must net to zero on consolidation; any mismatch blocks consolidation. */
export function checkIntercompanyElimination(pairs: IntercompanyBalancePair[]): {
  ok: boolean;
  mismatches: Array<IntercompanyBalancePair & { varianceMinor: number }>;
} {
  const mismatches: Array<IntercompanyBalancePair & { varianceMinor: number }> = [];
  for (const p of pairs) {
    const varianceMinor = p.entityABalanceMinor + p.entityBBalanceMinor;
    if (varianceMinor !== 0) mismatches.push({ ...p, varianceMinor });
  }
  return { ok: mismatches.length === 0, mismatches };
}

