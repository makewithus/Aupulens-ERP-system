/**
 * §67.14 System Integrity Rules (I-01 to I-23): catalog + live verification runner.
 */
import JournalEntry from "@/models/finance/JournalEntry";
import LedgerBalance from "@/models/finance/LedgerBalance";
import FiscalYearClose from "@/models/finance/FiscalYearClose";
import Account from "@/models/finance/Account";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { reconcileTenantLedger } from "./ledgerReconcile";
import { verifyAuditChain } from "@/lib/audit/chain";
import { buildStatement } from "./statements/engine";
import { fiscalYearStartDay } from "./statements/periods";
import { BUSINESS_TIMEZONE, dateInTimeZone } from "./reportDate";

export type IntegrityRuleId = `I-${"01" | "02" | "03" | "04" | "05" | "06" | "07" | "08" | "09" | "10" | "11" | "12" | "13" | "14" | "15" | "16" | "17" | "18" | "19" | "20" | "21" | "22" | "23"}`;

export interface IntegrityRuleDef {
  id: IntegrityRuleId;
  summary: string;
  enforcedIn: string;
  liveCheckable: boolean;
}

export const INTEGRITY_RULES: readonly IntegrityRuleDef[] = [
  { id: "I-01", summary: "Posted entries never change; corrections are reversals plus new linked entry", enforcedIn: "lib/accounting/posting.ts (H-12) + ESLint JOURNAL_WRITE_BAN", liveCheckable: true },
  { id: "I-02", summary: "Each source document posts once via per-entity idempotency key", enforcedIn: "lib/accounting/postEvent.ts + JournalEntry.idempotencyKey", liveCheckable: true },
  { id: "I-03", summary: "Balance checks (cash below zero, overdraft, limits) run inside tx with version check", enforcedIn: "lib/accounting/postingGuard.ts (H-09 CASH_BELOW_ZERO) + runFinancialTransaction", liveCheckable: true },
  { id: "I-04", summary: "Sub-ledgers tie to GL control accounts", enforcedIn: "lib/accounting/invariants.ts + ledgerReconcile.ts", liveCheckable: true },
  { id: "I-05", summary: "Stored balances match journal lines (lines are the source of truth)", enforcedIn: "lib/accounting/ledgerReconcile.ts (INV-1..3)", liveCheckable: true },
  { id: "I-06", summary: "Tamper-evident hash chain verified nightly across posted entries & audits", enforcedIn: "lib/audit/chain.ts + audit-chain-verify job", liveCheckable: true },
  { id: "I-07", summary: "IST business dates, Apr-Mar FY, period & fiscal-year locks", enforcedIn: "lib/accounting/fiscalYearLock.ts + transactionLock.ts", liveCheckable: false },
  { id: "I-08", summary: "Consecutive GST invoice & journal numbering with voided numbers preserved", enforcedIn: "lib/accounting/posting.ts + lib/sales/invoiceNumbering.ts", liveCheckable: false },
  { id: "I-09", summary: "Filed GST return months lock source invoices", enforcedIn: "Stage 7 GST return lock", liveCheckable: false },
  { id: "I-10", summary: "Credit/debit notes linked to original invoice & GST deadline", enforcedIn: "Stage 7 Sales/Purchase note guard", liveCheckable: false },
  { id: "I-11", summary: "Money in integer paise; per-line GST; <= ₹1 rounding cap (H-03)", enforcedIn: "lib/accounting/postingGuard.ts + journal-validation.ts", liveCheckable: false },
  { id: "I-12", summary: "Effective-dated GST/TDS rates from country pack on tax point date", enforcedIn: "lib/country-packs/rateTables.ts", liveCheckable: false },
  { id: "I-13", summary: "Sensitive master data (bank, GSTIN, PAN, terms) versioned & approval-gated", enforcedIn: "lib/masters/partyService.ts + lib/agents/checkpoint.ts", liveCheckable: false },
  { id: "I-14", summary: "Maker-checker separation of duties (creator cannot approve own posting/proposal)", enforcedIn: "lib/accounting/posting.ts (AT-22) + lib/agents/proposals.ts (SOD_VIOLATION)", liveCheckable: false },
  { id: "I-15", summary: "AI postings go through the posting guard, carry origin ai, respect closed periods & kill switch", enforcedIn: "lib/agents/{autonomy,proposals}.ts + postingGuard.ts", liveCheckable: false },
  { id: "I-16", summary: "Unmapped module events fail loudly to exceptions instead of silent skips", enforcedIn: "lib/events/relay.ts + lib/accounting/postEvent.ts", liveCheckable: false },
  { id: "I-17", summary: "Statements self-verify (BS balances, CF reconciles to closing cash)", enforcedIn: "lib/accounting/statements/engine.ts", liveCheckable: true },
  { id: "I-18", summary: "Year-end close zeroes P&L and carries BS balances cleanly", enforcedIn: "lib/accounting/yearEndClose.ts", liveCheckable: true },
  { id: "I-19", summary: "Used masters archived (never hard-deleted), 8-year retention, full export", enforcedIn: "lib/accounting/accountLifecycle.ts + lib/export/", liveCheckable: false },
  { id: "I-20", summary: "Bank statement lines deduplicated and reconciled once", enforcedIn: "lib/connect/fileIngest.ts + lib/accounting/bankReconcile.ts", liveCheckable: false },
  { id: "I-21", summary: "Stock valuation & moving average backdated receipt adjustments", enforcedIn: "Stage 7 INV-01..03", liveCheckable: false },
  { id: "I-22", summary: "Strict tenant/entity scoping on every query & journal", enforcedIn: "lib/db/tenantOwnershipGuard.ts + §69 CMP-01", liveCheckable: false },
  { id: "I-23", summary: "Compliance calendar tracking & statutory accruals", enforcedIn: "Stage 7 compliance calendar (PRA-02)", liveCheckable: false },
];

export interface IntegrityCheckResult {
  ruleId: IntegrityRuleId;
  ok: boolean;
  detail: string;
}

export async function runIntegrityAudit(
  tenantId: string,
  options: { asOf?: string } = {},
): Promise<{ ok: boolean; results: IntegrityCheckResult[] }> {
  const asOf = options.asOf ?? dateInTimeZone(new Date(), BUSINESS_TIMEZONE);
  const fyStart = fiscalYearStartDay(asOf);
  const results: IntegrityCheckResult[] = [];

  // I-01 / I-02: No posted entries should be un-balanced or duplicate an idempotencyKey
  const dupIdem = await JournalEntry.aggregate<{ _id: string; c: number }>([
    { $match: { tenantId, status: DOCUMENT_STATUS.POSTED, idempotencyKey: { $type: "string", $ne: "" } } },
    { $group: { _id: "$idempotencyKey", c: { $sum: 1 } } },
    { $match: { c: { $gt: 1 } } },
  ]);
  results.push({
    ruleId: "I-02",
    ok: dupIdem.length === 0,
    detail: dupIdem.length === 0 ? "All posted idempotency keys unique" : `${dupIdem.length} duplicate idempotencyKey(s) found`,
  });

  // I-03: No cash-class account with negative closing balance
  const cashAccounts = await Account.find({ tenantId, accountClass: "cash" }, "_id").lean<Array<{ _id: unknown }>>();
  let negCash = 0;
  if (cashAccounts.length > 0) {
    const agg = await LedgerBalance.aggregate<{ _id: unknown; net: number }>([
      { $match: { tenantId, accountId: { $in: cashAccounts.map((a) => a._id) } } },
      { $group: { _id: "$accountId", net: { $sum: { $subtract: ["$debitMinor", "$creditMinor"] } } } },
      { $match: { net: { $lt: 0 } } },
    ]);
    negCash = agg.length;
  }
  results.push({
    ruleId: "I-03",
    ok: negCash === 0,
    detail: negCash === 0 ? "All cash accounts non-negative" : `${negCash} cash account(s) below zero`,
  });

  // I-04 / I-05: Ledger reconcile (INV-1..3)
  const recon = await reconcileTenantLedger(tenantId, { emitAlerts: false });
  results.push({
    ruleId: "I-04",
    ok: recon.report.inv1.ok && recon.report.inv2.ok,
    detail: recon.report.inv1.ok && recon.report.inv2.ok ? "Journals and trial balance balanced" : recon.mismatchReasons.join("; ") || "INV-1/INV-2 mismatch detected",
  });
  results.push({
    ruleId: "I-05",
    ok: !recon.ledgerStoreActive || recon.report.inv3.ok,
    detail: !recon.ledgerStoreActive
      ? "Legacy tenant (pre-D13 cutover)"
      : recon.report.inv3.ok
        ? "Ledger store matches journal entries"
        : recon.mismatchReasons.join("; ") || "Ledger store mismatch",
  });

  // I-06: Tamper-evident hash chain verification
  const chain = await verifyAuditChain(tenantId, { tail: 500 });
  results.push({
    ruleId: "I-06",
    ok: chain.ok,
    detail: chain.ok
      ? `Verified ${chain.checked} audit row(s)`
      : `Chain broken${chain.brokenAt != null ? ` at seq ${chain.brokenAt}` : ""}${chain.reason ? `: ${chain.reason}` : ""}`,
  });

  // I-17: Statements self-verify (BS balances & CF ties)
  const [bs, cf] = await Promise.all([
    buildStatement({ tenantId, type: "bs", from: fyStart, to: asOf, columns: "total" }),
    buildStatement({ tenantId, type: "cf", from: fyStart, to: asOf, columns: "total" }),
  ]);
  const bsErrs = bs.validations.filter((v) => v.code === "BS_NOT_BALANCED");
  const cfErrs = cf.validations.filter((v) => v.code === "CF_NOT_RECONCILED");
  results.push({
    ruleId: "I-17",
    ok: bsErrs.length === 0 && cfErrs.length === 0,
    detail:
      bsErrs.length === 0 && cfErrs.length === 0
        ? "Balance Sheet & Cash Flow self-checks passed"
        : [...bsErrs, ...cfErrs].map((e) => e.message).join("; "),
  });

  // I-18: Closed fiscal years must have year-end close journal recorded
  const closedYears = await FiscalYearClose.find({ tenantId, status: "closed" }).lean<Array<{ fiscalYear: string; closeJournalId?: unknown }>>();
  const missingCloseJournal = closedYears.filter((y) => !y.closeJournalId);
  results.push({
    ruleId: "I-18",
    ok: missingCloseJournal.length === 0,
    detail: missingCloseJournal.length === 0 ? `${closedYears.length} closed FY(s) verified` : `${missingCloseJournal.length} closed FY missing closing journal`,
  });

  return { ok: results.every((r) => r.ok), results };
}

