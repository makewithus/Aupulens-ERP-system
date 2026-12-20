/**
 * LED-03 (FTG pp. 37-40, 57): single event-driven posting contract for the ledger (`postEvent`, `preview`, `reverseEntry`).
 * Wraps the PRD §66.3 posting engine and guard (`createPostedJournalEntry`, `guardJournal`, `reverseJournal`) while
 * enforcing declarative rule evaluation, canonical payload idempotency, period lock/soft-close, SoD, GST/TDS and FX checks.
 */
import crypto from "node:crypto";
import mongoose, { type ClientSession } from "mongoose";
import { z } from "zod";
import Account from "@/models/finance/Account";
import FxRate from "@/models/finance/FxRate";
import JournalEntry from "@/models/finance/JournalEntry";
import PeriodClosing from "@/models/finance/PeriodClosing";
import PostingRule, { type IPostingRule, type RuleJournalCode } from "@/models/finance/PostingRule";
import AiEvent from "@/models/ai/AiEvent";
import { resolveRoleAccounts, type AccountRoleId } from "@/lib/accounting/accountRoles";
import { getAccountClass, isAccountClassId } from "@/lib/accounting/classes/registry";
import { runFinancialTransaction, supportsTransactions } from "@/lib/accounting/financialTransaction";
import { FiscalYearClosedError, assertFiscalYearsOpen } from "@/lib/accounting/fiscalYearLock";
import { ensureLedgerStoreReady, fiscalYearLabel } from "@/lib/accounting/ledgerStore";
import { createPostedJournalEntry, reverseJournal, type PostingTx } from "@/lib/accounting/posting";
import { evaluateJournal, loadGuardFacts, toMinor, type GuardFacts, type JournalOrigin } from "@/lib/accounting/postingGuard";
import { BUSINESS_TIMEZONE, dateInTimeZone } from "@/lib/accounting/reportDate";
import { expandPostingRule, type ExpandedRuleLine, type ResolvedAccountSpec } from "@/lib/accounting/ruleEvaluator";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { assertTransactionNotLocked, TransactionLockError } from "@/lib/accounting/transactionLock";
import { INDIAN_STATES, normalizeIndianState } from "@/lib/constants/indianStates";
import { DOCUMENT_STATUS, PERIOD_CLOSING_STATUS, VOUCHER_TYPE, type VoucherType } from "@/lib/constants/statuses";
import { enqueueBusinessEvent } from "@/lib/events/outbox";

export type Actor = {
  kind: "user" | "agent" | "system";
  id: string;
  name?: string;
  role?: string;
  permissions?: string[];
};

export interface BusinessEventInput {
  type: string;
  version?: number;
  docId: string;
  docNumber?: string;
  occurredAt: Date | string;
  revision?: number;
  module?: string;
  eventId?: string;
  proposalId?: string;
  actors?: {
    requestedBy?: Actor;
    approvedBy?: Actor;
    postedBy?: Actor;
  };
  payload: Record<string, unknown>;
}

export type PostingErrorCode =
  | "NO_RULE"
  | "RULE_CONDITION_FALSE"
  | "UNBALANCED"
  | "ACCOUNT_NOT_FOUND"
  | "ACCOUNT_IS_GROUP"
  | "CONTROL_ACCOUNT_DIRECT"
  | "PERIOD_LOCKED"
  | "PERIOD_SOFT_CLOSED"
  | "SOD_VIOLATION"
  | "DUPLICATE"
  | "PAYLOAD_INVALID"
  | "TAX_MISMATCH"
  | "CURRENCY_MISSING_RATE";

export interface PostErrorItem {
  code: PostingErrorCode;
  detail: string;
  at?: string;
}

export type PostResult =
  | {
      ok: true;
      entryId: mongoose.Types.ObjectId;
      number: string;
      lines: any[];
      ruleId: mongoose.Types.ObjectId | null;
      deduped?: boolean;
      warnings?: string[];
    }
  | {
      ok: false;
      code: PostingErrorCode;
      detail: string;
      at?: string;
      errors?: PostErrorItem[];
    };

export interface PostEventContext {
  tenantId: string;
  actor: Actor;
  session?: ClientSession | null;
  dryRun?: boolean;
  /** PLT-12 Business Twin: a planned event whose parties do not exist yet (a hire not on payroll). Only with dryRun; skips H-06 party presence only. */
  hypothetical?: boolean;
}

const JOURNAL_MAP: Record<RuleJournalCode, { journalType: "general" | "sale" | "purchase" | "bank" | "cash"; voucherType: VoucherType; origin: JournalOrigin }> = {
  GEN: { journalType: "general", voucherType: VOUCHER_TYPE.JOURNAL, origin: "manual" },
  SAL: { journalType: "sale", voucherType: VOUCHER_TYPE.SALES, origin: "sales" },
  PUR: { journalType: "purchase", voucherType: VOUCHER_TYPE.PURCHASE, origin: "purchase" },
  BNK: { journalType: "bank", voucherType: VOUCHER_TYPE.PAYMENT, origin: "banking" },
  CSH: { journalType: "cash", voucherType: VOUCHER_TYPE.PAYMENT, origin: "banking" },
  INV: { journalType: "general", voucherType: VOUCHER_TYPE.JOURNAL, origin: "inventory" },
  PAY: { journalType: "general", voucherType: VOUCHER_TYPE.JOURNAL, origin: "payroll" },
  DEP: { journalType: "general", voucherType: VOUCHER_TYPE.JOURNAL, origin: "depreciation" },
  CLS: { journalType: "general", voucherType: VOUCHER_TYPE.JOURNAL, origin: "period_close" },
  MFG: { journalType: "general", voucherType: VOUCHER_TYPE.JOURNAL, origin: "manufacturing" },
  LOG: { journalType: "general", voucherType: VOUCHER_TYPE.JOURNAL, origin: "logistics" },
  PRJ: { journalType: "general", voucherType: VOUCHER_TYPE.JOURNAL, origin: "projects" },
};

const ROLE_ALIASES: Record<string, AccountRoleId> = {
  payable: "ap_control",
  receivable: "ar_control",
  revenue: "default_revenue",
  expense: "default_expense",
};

const CONTROL_ROLES = new Set(["AR", "AP", "TAX", "INVENTORY"]);
const INDIAN_STATE_SET = new Set(INDIAN_STATES.map(normalizeIndianState));

// ─── Payload zod registry (Pipeline step 1) ───────────────────────

const positiveNumber = z.number().finite().nonnegative();
const taxEntrySchema = z.object({
  kind: z.string().min(1),
  amount: z.number().finite().min(0),
  rate: z.number().finite().min(0).optional(),
  base: z.number().finite().min(0).optional(),
  itcEligible: z.boolean().optional(),
  expenseAccountId: z.string().optional(),
  section: z.string().optional(),
}).passthrough();

const billApprovedPayload = z.object({
  docNumber: z.string().min(1).optional(),
  partnerId: z.string().min(1),
  total: positiveNumber,
  currency: z.string().optional(),
  fxRate: z.number().positive().optional(),
  supplierState: z.string().optional(),
  placeOfSupply: z.string().optional(),
  supplierGstin: z.string().optional(),
  companyGstin: z.string().optional(),
  lines: z.array(z.object({
    accountId: z.string().optional(),
    taxable: z.number().finite().min(0),
    description: z.string().optional(),
    dims: z.record(z.string(), z.string()).optional(),
  }).passthrough()).min(1),
  variances: z.array(z.object({
    accountId: z.string().min(1),
    amount: z.number().finite(),
    description: z.string().optional(),
    dims: z.record(z.string(), z.string()).optional(),
  }).passthrough()).optional(),
  taxes: z.array(taxEntrySchema).optional(),
  tds: z.object({
    section: z.string().optional(),
    amount: z.number().finite().min(0),
    rate: z.number().finite().min(0).optional(),
    base: z.number().finite().min(0).optional(),
    threshold: z.number().finite().min(0).optional(),
  }).passthrough().optional(),
}).passthrough();

const invoiceIssuedPayload = billApprovedPayload.extend({
  customerState: z.string().optional(),
});

const paymentEventPayload = z.object({
  docNumber: z.string().min(1).optional(),
  partnerId: z.string().min(1),
  netReceived: z.number().finite().min(0).optional(),
  netPaid: z.number().finite().min(0).optional(),
  allocated: z.number().finite().min(0).default(0),
  unallocated: z.number().finite().min(0).default(0),
  charges: z.number().finite().min(0).optional(),
  tds: z.number().finite().min(0).optional(),
  depositAccountId: z.string().optional(),
  paymentAccountId: z.string().optional(),
  currency: z.string().optional(),
  fxRate: z.number().positive().optional(),
}).passthrough();

const manualJournalPayload = z.object({
  currency: z.string().optional(),
  fxRate: z.number().positive().optional(),
  lines: z.array(z.object({
    accountId: z.string().min(1),
    debit: z.number().finite().min(0).default(0),
    credit: z.number().finite().min(0).default(0),
    partnerId: z.string().optional(),
    dims: z.record(z.string(), z.string()).optional(),
    label: z.string().optional(),
  }).passthrough()).min(1),
}).passthrough();

const payrollFinalisedPayload = z.object({
  docNumber: z.string().min(1).optional(),
  payrollRunId: z.string().optional(),
  gross: z.number().finite().positive(),
  net: z.number().finite().min(0),
  statutory: z.number().finite().min(0).optional(),
  tds: z.number().finite().min(0).optional(),
}).passthrough();

const payrollFinalisedV2Payload = z.object({
  docNumber: z.string().min(1).optional(),
  payrollRunId: z.string().min(1),
  periodLabel: z.string().min(1),
  costLines: z.array(z.object({
    code: z.string().min(1),
    accountRole: z.string().min(1),
    amount: z.number().finite().nonnegative(),
    dims: z.record(z.string(), z.string()).optional(),
  }).passthrough()).min(1),
  net: z.number().finite().nonnegative(),
  liabilities: z.array(z.object({
    code: z.string().min(1),
    role: z.string().min(1),
    amount: z.number().finite().nonnegative(),
  }).passthrough()).default([]),
}).passthrough();

const payrollPaidPayload = z.object({
  docNumber: z.string().min(1).optional(),
  payrollRunId: z.string().min(1),
  net: z.number().finite().positive(),
  bankAccountId: z.string().optional(),
}).passthrough();

const statutoryRemittedPayload = z.object({
  docNumber: z.string().min(1).optional(),
  periodLabel: z.string().min(1),
  bankAccountId: z.string().optional(),
  total: z.number().finite().positive(),
  items: z.array(z.object({
    code: z.string().min(1),
    role: z.string().min(1),
    amount: z.number().finite().positive(),
  }).passthrough()).min(1),
}).passthrough();

const hrExpenseClaimPayload = z.object({
  docNumber: z.string().min(1).optional(),
  partnerId: z.string().min(1),
  total: z.number().finite().positive(),
  lines: z.array(z.object({
    amount: z.number().finite().positive(),
    accountId: z.string().optional(),
    dims: z.record(z.string(), z.string()).optional(),
    description: z.string().optional(),
  }).passthrough()).min(1),
  taxes: z.array(z.object({
    kind: z.string().min(1),
    amount: z.number().finite().nonnegative(),
  }).passthrough()).optional(),
}).passthrough();

const hrFnfSettledPayload = z.object({
  docNumber: z.string().min(1).optional(),
  partnerId: z.string().min(1),
  employeeName: z.string().optional(),
  components: z.array(z.object({
    code: z.string().min(1),
    role: z.string().min(1),
    amount: z.number().finite().positive(),
  }).passthrough()).min(1),
  recoveries: z.array(z.object({
    code: z.string().min(1),
    role: z.string().min(1),
    amount: z.number().finite().positive(),
  }).passthrough()).optional(),
  netPayable: z.number().finite().nonnegative(),
}).passthrough();

const expensePaidPayload = z.object({
  docNumber: z.string().min(1).optional(),
  partnerId: z.string().optional(),
  expenseAccountId: z.string().min(1),
  paymentAccountId: z.string().min(1),
  gross: z.number().finite().positive(),
  tds: z.number().finite().min(0).default(0),
  netPaid: z.number().finite().nonnegative(),
  tdsSection: z.string().optional(),
  narration: z.string().optional(),
}).passthrough();

const bankTransferredPayload = z.object({
  docNumber: z.string().min(1).optional(),
  fromBankAccountId: z.string().min(1),
  toBankAccountId: z.string().min(1),
  amount: z.number().finite().positive(),
}).passthrough();

const accrualCreatedPayload = z.object({
  docNumber: z.string().min(1).optional(),
  expenseAccountId: z.string().min(1),
  accruedAccountId: z.string().min(1),
  partnerId: z.string().optional(),
  amount: z.number().finite().positive(),
  narration: z.string().optional(),
}).passthrough();

const inventoryLinePayload = z.object({
  itemId: z.string().min(1),
  itemCode: z.string().optional(),
  qty: z.number().finite(),
  valueMinor: z.number().int().optional(),
  cogsValueMinor: z.number().int().optional(),
  varianceMinor: z.number().int().optional(),
  valueDeltaMinor: z.number().int().optional(),
  dims: z.record(z.string(), z.string()).optional(),
  fromDims: z.record(z.string(), z.string()).optional(),
  toDims: z.record(z.string(), z.string()).optional(),
  accounts: z.record(z.string(), z.string()).optional(),
}).passthrough();

const inventoryValidatedPayload = z.object({
  docNumber: z.string().optional(),
  partnerId: z.string().optional(),
  clearingAccountId: z.string().optional(),
  totalMinor: z.number().int().optional(),
  lines: z.array(inventoryLinePayload).min(1),
}).passthrough();

const mfgMaterialIssuedPayload = z.object({
  docNumber: z.string().optional(),
  wipAccountId: z.string().min(1),
  totalMinor: z.number().int().positive(),
  dims: z.record(z.string(), z.string()).optional(),
  lines: z.array(z.object({
    itemId: z.string().min(1),
    itemCode: z.string().optional(),
    rawAccountId: z.string().min(1),
    valueMinor: z.number().int().positive(),
    dims: z.record(z.string(), z.string()).optional(),
  }).passthrough()).min(1),
}).passthrough();

const mfgOperationReportedPayload = z.object({
  docNumber: z.string().optional(),
  wipAccountId: z.string().min(1),
  totalMinor: z.number().int().positive(),
  overheadMinor: z.number().int().min(0).default(0),
  labourMinor: z.number().int().min(0).default(0),
  subcontractMinor: z.number().int().min(0).default(0),
  overheadAccountId: z.string().optional(),
  labourAccountId: z.string().optional(),
  subcontractAccountId: z.string().optional(),
  dims: z.record(z.string(), z.string()).optional(),
}).passthrough();

const mfgScrapRecordedPayload = z.object({
  docNumber: z.string().optional(),
  wipAccountId: z.string().min(1),
  scrapAccountId: z.string().min(1),
  amountMinor: z.number().int().positive(),
  reason: z.string().optional(),
  dims: z.record(z.string(), z.string()).optional(),
}).passthrough();

const mfgProductionCompletedPayload = z.object({
  docNumber: z.string().optional(),
  wipAccountId: z.string().min(1),
  fgAccountId: z.string().min(1),
  fgValueMinor: z.number().int().nonnegative(),
  byproducts: z.array(z.object({
    accountId: z.string().min(1),
    valueMinor: z.number().int().positive(),
    itemCode: z.string().optional(),
  }).passthrough()).optional(),
  dims: z.record(z.string(), z.string()).optional(),
}).passthrough();

const mfgOrderClosedPayload = z.object({
  docNumber: z.string().optional(),
  wipAccountId: z.string().min(1),
  varianceAccountId: z.string().min(1),
  varianceSign: z.enum(["debit_variance", "credit_variance"]),
  varianceAbsMinor: z.number().int().positive(),
  dims: z.record(z.string(), z.string()).optional(),
}).passthrough();

const logisticsCustomsAssessedPayload = z.object({
  docNumber: z.string().optional(),
  customsAuthorityPartyId: z.string().optional(),
  bcdPlusSwsMinor: z.number().int().nonnegative(),
  igstMinor: z.number().int().nonnegative(),
  totalMinor: z.number().int().positive(),
  inventoryAccountId: z.string().optional(),
  igstAccountId: z.string().optional(),
  payableAccountId: z.string().optional(),
  dims: z.record(z.string(), z.string()).optional(),
}).passthrough();

const logisticsCustomsPaidPayload = z.object({
  docNumber: z.string().optional(),
  customsAuthorityPartyId: z.string().optional(),
  totalMinor: z.number().int().positive(),
  bankAccountId: z.string().optional(),
  payableAccountId: z.string().optional(),
  dims: z.record(z.string(), z.string()).optional(),
}).passthrough();

const logisticsFreightBilledPayload = z.object({
  docNumber: z.string().optional(),
  carrierPartyId: z.string().min(1),
  freightMinor: z.number().int().positive(),
  gstMinor: z.number().int().nonnegative().default(0),
  totalMinor: z.number().int().positive(),
  expenseScope: z.enum(["inventory_landed", "operating_expense"]),
  inventoryAccountId: z.string().optional(),
  expenseAccountId: z.string().optional(),
  igstAccountId: z.string().optional(),
  payableAccountId: z.string().optional(),
  dims: z.record(z.string(), z.string()).optional(),
}).passthrough();

const projectsTimesheetApprovedPayload = z.object({
  docNumber: z.string().optional(),
  totalMinor: z.number().int().positive(),
  labourCostAccountId: z.string().optional(),
  labourAbsorbedAccountId: z.string().optional(),
  dims: z.record(z.string(), z.string()).optional(),
}).passthrough();

const projectsMaterialIssuedPayload = z.object({
  docNumber: z.string().optional(),
  totalMinor: z.number().int().positive(),
  materialCostAccountId: z.string().optional(),
  inventoryAccountId: z.string().optional(),
  dims: z.record(z.string(), z.string()).optional(),
}).passthrough();

const projectsRevenueRecognisedPayload = z.object({
  docNumber: z.string().optional(),
  direction: z.enum(["accrual", "reversal"]),
  absDeltaMinor: z.number().int().positive(),
  unbilledAccountId: z.string().min(1),
  revenueAccountId: z.string().optional(),
  partnerId: z.string().optional(),
  dims: z.record(z.string(), z.string()).optional(),
}).passthrough();

const projectsClosedPayload = z.object({
  docNumber: z.string().optional(),
  direction: z.enum(["clear_asset", "clear_liability"]),
  absResidualMinor: z.number().int().positive(),
  unbilledAccountId: z.string().min(1),
  partnerId: z.string().optional(),
  liabilityAccountId: z.string().optional(),
  revenueAccountId: z.string().optional(),
  dims: z.record(z.string(), z.string()).optional(),
}).passthrough();

const projectsLossProvidedPayload = z.object({
  docNumber: z.string().optional(),
  lossMinor: z.number().int().positive(),
  lossExpenseAccountId: z.string().min(1),
  provisionAccountId: z.string().min(1),
  dims: z.record(z.string(), z.string()).optional(),
}).passthrough();

const revenueRecognisedPayload = z.object({
  docNumber: z.string().min(1).optional(),
  partnerId: z.string().min(1),
  amount: z.number().finite().positive(),
  periodLabel: z.string().optional(),
  scheduleId: z.string().optional(),
}).passthrough();

const PAYLOAD_SCHEMAS = new Map<string, z.ZodType>();
export function registerLedgerPayloadSchema(eventType: string, version: number, schema: z.ZodType): void {
  PAYLOAD_SCHEMAS.set(`${eventType}@${version}`, schema);
}
registerLedgerPayloadSchema("purchase.bill.approved", 1, billApprovedPayload);
registerLedgerPayloadSchema("purchase.return.validated", 1, billApprovedPayload);
registerLedgerPayloadSchema("sales.invoice.issued", 1, invoiceIssuedPayload);
registerLedgerPayloadSchema("sales.revenue.recognised", 1, revenueRecognisedPayload);
registerLedgerPayloadSchema("sales.payment.received", 1, paymentEventPayload);
registerLedgerPayloadSchema("purchase.bill.paid", 1, paymentEventPayload);
registerLedgerPayloadSchema("journal.manual.posted", 1, manualJournalPayload);
registerLedgerPayloadSchema("hr.payroll.finalised", 1, payrollFinalisedPayload);
registerLedgerPayloadSchema("hr.payroll.finalised", 2, payrollFinalisedV2Payload);
registerLedgerPayloadSchema("hr.payroll.paid", 1, payrollPaidPayload);
registerLedgerPayloadSchema("hr.statutory.remitted", 1, statutoryRemittedPayload);
registerLedgerPayloadSchema("hr.expense_claim.approved", 1, hrExpenseClaimPayload);
registerLedgerPayloadSchema("hr.fnf.settled", 1, hrFnfSettledPayload);
registerLedgerPayloadSchema("finance.expense.paid", 1, expensePaidPayload);
registerLedgerPayloadSchema("finance.bank.transferred", 1, bankTransferredPayload);
registerLedgerPayloadSchema("finance.accrual.created", 1, accrualCreatedPayload);
registerLedgerPayloadSchema("inventory.receipt.validated", 1, inventoryValidatedPayload);
registerLedgerPayloadSchema("inventory.delivery.validated", 1, inventoryValidatedPayload);
registerLedgerPayloadSchema("inventory.adjustment.validated", 1, inventoryValidatedPayload);
registerLedgerPayloadSchema("inventory.transfer.validated", 1, inventoryValidatedPayload);
registerLedgerPayloadSchema("inventory.landed_cost.applied", 1, inventoryValidatedPayload);
registerLedgerPayloadSchema("mfg.order.material_issued", 1, mfgMaterialIssuedPayload);
registerLedgerPayloadSchema("mfg.operation.reported", 1, mfgOperationReportedPayload);
registerLedgerPayloadSchema("mfg.scrap.recorded", 1, mfgScrapRecordedPayload);
registerLedgerPayloadSchema("mfg.production.completed", 1, mfgProductionCompletedPayload);
registerLedgerPayloadSchema("mfg.order.closed", 1, mfgOrderClosedPayload);
registerLedgerPayloadSchema("logistics.customs.assessed", 1, logisticsCustomsAssessedPayload);
registerLedgerPayloadSchema("logistics.customs.paid", 1, logisticsCustomsPaidPayload);
registerLedgerPayloadSchema("logistics.freight.billed", 1, logisticsFreightBilledPayload);
registerLedgerPayloadSchema("projects.timesheet.approved", 1, projectsTimesheetApprovedPayload);
registerLedgerPayloadSchema("projects.cost.material_issued", 1, projectsMaterialIssuedPayload);
registerLedgerPayloadSchema("projects.revenue.recognised", 1, projectsRevenueRecognisedPayload);
registerLedgerPayloadSchema("projects.project.closed", 1, projectsClosedPayload);
registerLedgerPayloadSchema("projects.loss.provided", 1, projectsLossProvidedPayload);
registerLedgerPayloadSchema("projects.loss.reversed", 1, projectsLossProvidedPayload);

// ─── Canonical JSON hashing for idempotency ───────────────────────

function canonicalJson(val: unknown): string {
  if (val === null || typeof val !== "object") return JSON.stringify(val);
  if (val instanceof Date) return JSON.stringify(val.toISOString());
  if (Array.isArray(val)) return `[${val.map(canonicalJson).join(",")}]`;
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function hashEventPayload(event: BusinessEventInput): string {
  return crypto
    .createHash("sha256")
    .update(canonicalJson({ type: event.type, version: event.version ?? 1, docId: String(event.docId), payload: event.payload }))
    .digest("hex");
}

function idempotencyKeyFor(tenantId: string, event: BusinessEventInput): string {
  const revision = event.revision ?? (event.payload?.revision as number | undefined) ?? 0;
  return `${tenantId}:${event.type}:${String(event.docId)}:${revision}`;
}

function fail(errors: PostErrorItem[]): PostResult {
  const primary = errors[0];
  return {
    ok: false,
    code: primary.code,
    detail: primary.detail,
    ...(primary.at ? { at: primary.at } : {}),
    ...(errors.length > 1 ? { errors } : {}),
  };
}

// ─── Account spec resolution & validation ─────────────────────────

function normalizeRoleName(raw: string): AccountRoleId | string {
  const lower = raw.trim().toLowerCase();
  return ROLE_ALIASES[lower] ?? lower;
}

async function resolveExpandedAccounts(
  tenantId: string,
  expanded: ExpandedRuleLine[],
  session: ClientSession | null,
): Promise<{ lines: any[]; errors: PostErrorItem[] }> {
  const errors: PostErrorItem[] = [];
  const roleKeys = new Set<string>();
  const codeKeys = new Set<string>();
  const payloadIds = new Set<string>();

  for (const l of expanded) {
    if (l.account.kind === "byRole") roleKeys.add(String(normalizeRoleName(l.account.value)));
    else if (l.account.kind === "byCode" && l.account.value) codeKeys.add(l.account.value.trim());
    else if (l.account.kind === "fromPayload" && mongoose.isValidObjectId(l.account.value)) payloadIds.add(l.account.value);
  }

  const roleMap = new Map<string, string>();
  for (const r of roleKeys) {
    try {
      const resolved = await resolveRoleAccounts(tenantId, [r as AccountRoleId], { session, persist: false });
      const acc = resolved.get(r as AccountRoleId);
      if (acc) roleMap.set(r, String(acc._id));
    } catch {
      // Handled as ACCOUNT_NOT_FOUND below per line
    }
  }

  const byCodeMap = new Map<string, string>();
  if (codeKeys.size) {
    const codes = [...codeKeys];
    const rows = await Account.find(
      { tenantId, $or: [{ code: { $in: codes } }, { accountCode: { $in: codes } }] },
      "_id code accountCode isActive status",
      { session },
    ).lean<Array<{ _id: unknown; code?: string; accountCode?: string; isActive?: boolean; status?: string }>>();
    for (const r of rows) {
      if (r.code) byCodeMap.set(r.code, String(r._id));
      if (r.accountCode && !byCodeMap.has(r.accountCode)) byCodeMap.set(r.accountCode, String(r._id));
    }
  }

  const resolvedIds = new Set<string>(payloadIds);
  for (const id of roleMap.values()) resolvedIds.add(id);
  for (const id of byCodeMap.values()) resolvedIds.add(id);

  const accDocs = resolvedIds.size
    ? await Account.find({ tenantId, _id: { $in: [...resolvedIds] } }, "_id accountClass accountName name isActive status isPosting", { session })
        .lean<Array<Record<string, any>>>()
    : [];
  const accById = new Map(accDocs.map((a) => [String(a._id), a]));

  const journalLines: any[] = [];
  expanded.forEach((l, i) => {
    let accountId: string | undefined;
    if (l.account.kind === "byRole") accountId = roleMap.get(String(normalizeRoleName(l.account.value)));
    else if (l.account.kind === "byCode") accountId = byCodeMap.get(l.account.value.trim());
    else if (l.account.kind === "fromPayload" && mongoose.isValidObjectId(l.account.value)) accountId = l.account.value;

    const acc = accountId ? accById.get(accountId) : undefined;
    if (!acc) {
      errors.push({
        code: "ACCOUNT_NOT_FOUND",
        detail: `Account (${l.account.kind}:${l.account.value || "missing"}) not found in workspace "${tenantId}".`,
        at: `lines.${i}`,
      });
      return;
    }
    if (acc.isActive === false || (acc.status ?? "active") !== "active") {
      errors.push({
        code: "ACCOUNT_NOT_FOUND",
        detail: `Account "${acc.accountName || acc.name || accountId}" is inactive.`,
        at: `lines.${i}`,
      });
      return;
    }
    if (acc.isPosting === false || acc.accountClass === "group") {
      errors.push({
        code: "ACCOUNT_IS_GROUP",
        detail: `Account "${acc.accountName || acc.name || accountId}" is a group header and cannot accept lines.`,
        at: `lines.${i}`,
      });
      return;
    }

    journalLines.push({
      accountId: acc._id,
      ...(l.partnerId && mongoose.isValidObjectId(l.partnerId) ? { partnerId: l.partnerId } : {}),
      ...(l.dimensions ? { dimensions: l.dimensions } : {}),
      ...(l.tax ? { tax: l.tax } : {}),
      label: l.label,
      debit: l.side === "D" ? l.rupees : 0,
      credit: l.side === "C" ? l.rupees : 0,
    });
  });

  return { lines: journalLines, errors };
}

// ─── Currency, GST/TDS tax, Period, and SoD checks ────────────────

async function checkCurrency(tenantId: string, payload: Record<string, unknown>, date: Date, session: ClientSession | null): Promise<PostErrorItem | null> {
  const rawCurr = typeof payload.currency === "string" ? payload.currency.trim().toUpperCase() : "INR";
  if (!rawCurr || rawCurr === "INR") return null;
  const fx = Number(payload.fxRate ?? 0);
  if (Number.isFinite(fx) && fx > 0) return null;
  const rateRow = await FxRate.findOne(
    { tenantId, fromCurrency: rawCurr, toCurrency: "INR", rateDate: { $lte: date } },
    "rate",
    { sort: { rateDate: -1 }, session },
  ).lean<{ rate?: number }>();
  if (rateRow?.rate && Number.isFinite(rateRow.rate) && rateRow.rate > 0) return null;
  return { code: "CURRENCY_MISSING_RATE", detail: `Missing exchange rate from ${rawCurr} to INR.`, at: "payload.fxRate" };
}

function gstinStateCode(gstin: unknown): string | null {
  if (typeof gstin !== "string") return null;
  const m = /^(\d{2})[A-Z]{5}\d{4}[A-Z]/i.exec(gstin.trim());
  return m ? m[1] : null;
}

function checkTaxRules(payload: Record<string, unknown>, eventDate?: Date): PostErrorItem[] {
  const errors: PostErrorItem[] = [];
  const taxes = Array.isArray(payload.taxes) ? (payload.taxes as Array<Record<string, unknown>>) : [];

  if (payload.exportUnderLut === true) {
    const refDate = eventDate && !Number.isNaN(eventDate.getTime()) ? eventDate : new Date();
    if (payload.lutValidTo) {
      const lutDate = new Date(String(payload.lutValidTo));
      if (!Number.isNaN(lutDate.getTime()) && lutDate.getTime() < refDate.getTime()) {
        errors.push({ code: "TAX_MISMATCH", detail: "Export LUT has expired as of the invoice date.", at: "payload.lutValidTo" });
      }
    }
    const nonZero = taxes.filter((t) => Number(t.amount ?? 0) > 0);
    if (nonZero.length > 0) {
      errors.push({ code: "TAX_MISMATCH", detail: "Export/SEZ under LUT is zero-rated and cannot charge GST.", at: "payload.taxes" });
    }
    return errors;
  }

  const counterpartyCode = gstinStateCode(payload.customerGstin ?? payload.supplierGstin);
  const companyCode = gstinStateCode(payload.companyGstin);
  let intraState: boolean | null = null;

  if (counterpartyCode && companyCode) {
    intraState = counterpartyCode === companyCode;
    const posNorm =
      typeof payload.placeOfSupply === "string" && payload.placeOfSupply.trim()
        ? normalizeIndianState(payload.placeOfSupply)
        : null;
    if (posNorm && !INDIAN_STATE_SET.has(posNorm)) {
      errors.push({ code: "TAX_MISMATCH", detail: "Invalid placeOfSupply for GST split.", at: "payload.placeOfSupply" });
    }
  } else if (typeof payload.supplierState === "string" && typeof payload.placeOfSupply === "string" && payload.supplierState.trim() && payload.placeOfSupply.trim()) {
    const s = normalizeIndianState(payload.supplierState);
    const p = normalizeIndianState(payload.placeOfSupply);
    if (!INDIAN_STATE_SET.has(s) || !INDIAN_STATE_SET.has(p)) {
      errors.push({ code: "TAX_MISMATCH", detail: "Invalid supplierState or placeOfSupply for GST split.", at: "payload.placeOfSupply" });
    } else {
      intraState = s === p;
    }
  }

  let cgstMinor = 0;
  let sgstMinor = 0;
  let igstMinor = 0;
  taxes.forEach((t, idx) => {
    const kind = String(t.kind ?? "").trim().toUpperCase();
    const amt = toMinor(Number(t.amount ?? 0));
    if (kind === "CGST") cgstMinor += amt;
    else if (kind === "SGST" || kind === "UTGST") sgstMinor += amt;
    else if (kind === "IGST") igstMinor += amt;

    if (typeof t.base === "number" && typeof t.rate === "number") {
      const expectedMinor = Math.round(t.base * (t.rate / 100) * 100);
      if (Math.abs(amt - expectedMinor) > 100) {
        errors.push({ code: "TAX_MISMATCH", detail: `${kind} amount (${amt / 100}) mismatches ${t.rate}% of ${t.base}.`, at: `payload.taxes.${idx}.amount` });
      }
    }
  });

  if (intraState === true) {
    if (igstMinor > 0) errors.push({ code: "TAX_MISMATCH", detail: "Intra-state supply cannot charge IGST.", at: "payload.taxes" });
    if (Math.abs(cgstMinor - sgstMinor) > 1) errors.push({ code: "TAX_MISMATCH", detail: `Intra-state CGST (${cgstMinor / 100}) must equal SGST (${sgstMinor / 100}).`, at: "payload.taxes" });
  } else if (intraState === false) {
    if (cgstMinor > 0 || sgstMinor > 0) errors.push({ code: "TAX_MISMATCH", detail: "Inter-state supply must charge IGST only, not CGST/SGST.", at: "payload.taxes" });
  }

  const tds = payload.tds as Record<string, unknown> | undefined;
  if (tds && typeof tds === "object") {
    const tdsAmt = Number(tds.amount ?? 0);
    const tdsBase = Number(tds.base ?? payload.total ?? 0);
    const tdsThreshold = typeof tds.threshold === "number" ? tds.threshold : null;
    if (tdsThreshold !== null && tdsBase < tdsThreshold && tdsAmt > 0) {
      errors.push({ code: "TAX_MISMATCH", detail: `TDS (${tdsAmt}) cannot be deducted when base (${tdsBase}) is below threshold (${tdsThreshold}).`, at: "payload.tds.amount" });
    }
    if (typeof tds.rate === "number" && tdsAmt > 0) {
      const expected = Math.round(tdsBase * (tds.rate / 100) * 100);
      if (Math.abs(toMinor(tdsAmt) - expected) > 100) {
        errors.push({ code: "TAX_MISMATCH", detail: `TDS amount (${tdsAmt}) mismatches ${tds.rate}% of ${tdsBase}.`, at: "payload.tds.amount" });
      }
    }
  }

  return errors;
}

async function checkPeriodState(
  tenantId: string,
  origin: JournalOrigin,
  date: Date,
  actor: Actor,
  session: ClientSession | null,
): Promise<{ errors: PostErrorItem[]; softClosedOverride: boolean }> {
  const errors: PostErrorItem[] = [];
  let softClosedOverride = false;

  try {
    await assertFiscalYearsOpen(tenantId, [date], session);
  } catch (e) {
    if (e instanceof FiscalYearClosedError) errors.push({ code: "PERIOD_LOCKED", detail: e.message, at: "occurredAt" });
    else throw e;
  }

  const lockModule = origin === "sales" ? "sales" : origin === "purchase" ? "purchases" : origin === "banking" ? "banking" : "accountant";
  try {
    await assertTransactionNotLocked(tenantId, lockModule, date);
  } catch (e) {
    if (e instanceof TransactionLockError) errors.push({ code: "PERIOD_LOCKED", detail: e.message, at: "occurredAt" });
    else throw e;
  }

  const iso = dateInTimeZone(date, BUSINESS_TIMEZONE);
  const calYear = Number(iso.slice(0, 4));
  const month = Number(iso.slice(5, 7));
  const fyStartYear = month >= 4 ? calYear : calYear - 1;
  const periodRow = await PeriodClosing.findOne(
    { tenantId, month, fiscalYear: { $in: [calYear, fyStartYear] } },
    "status name",
    { session },
  ).lean<{ status?: string; name?: string }>();

  if (periodRow) {
    if (periodRow.status === PERIOD_CLOSING_STATUS.CLOSED || periodRow.status === PERIOD_CLOSING_STATUS.STATEMENTS_GENERATED) {
      errors.push({ code: "PERIOD_LOCKED", detail: `Accounting period ${periodRow.name || `${iso.slice(0, 7)}`} is closed.`, at: "occurredAt" });
    } else if (
      periodRow.status === PERIOD_CLOSING_STATUS.LOCKED ||
      periodRow.status === PERIOD_CLOSING_STATUS.ACCRUALS_POSTED ||
      periodRow.status === PERIOD_CLOSING_STATUS.RECONCILED
    ) {
      const canOverride = Boolean(actor.permissions?.includes("finance.close.override"));
      if (!canOverride) {
        errors.push({
          code: "PERIOD_SOFT_CLOSED",
          detail: `Period ${periodRow.name || iso.slice(0, 7)} is soft-closed (${periodRow.status}); finance.close.override is required.`,
          at: "occurredAt",
        });
      } else {
        softClosedOverride = true;
      }
    }
  }

  return { errors, softClosedOverride };
}

function checkSod(rule: IPostingRule, event: BusinessEventInput, actor: Actor): PostErrorItem | null {
  const reqId = event.actors?.requestedBy?.id;
  const appId = event.actors?.approvedBy?.id;
  if (reqId && appId && String(reqId) === String(appId)) {
    return { code: "SOD_VIOLATION", detail: "Approver must be a different user from requester (SoD).", at: "actors.approvedBy" };
  }
  const needsApproval = Boolean(rule.requiresApproval || event.payload?.requiresApproval);
  if (needsApproval && !appId) {
    if (!reqId || String(reqId) === String(actor.id)) {
      return { code: "SOD_VIOLATION", detail: "Approval by a different user is required before posting.", at: "actors.approvedBy" };
    }
  }
  return null;
}

function mapGuardViolations(
  origin: JournalOrigin,
  lines: any[],
  facts: GuardFacts,
  ruleJournal: RuleJournalCode,
  payrollRunId?: string,
): PostErrorItem[] {
  const result = evaluateJournal(
    {
      date: new Date(),
      origin,
      ...(payrollRunId ? { payrollRunId } : {}),
      lines: lines.map((l) => ({
        accountId: String(l.accountId),
        debitMinor: toMinor(l.debit),
        creditMinor: toMinor(l.credit),
        partyId: l.partnerId ? String(l.partnerId) : null,
        dimensions: l.dimensions,
      })),
    },
    facts,
  );

  const out: PostErrorItem[] = [];
  for (const v of result.violations) {
    // Module posting rules reach control / module accounts intentionally (FTG p. 39); manual entries (GEN) cannot.
    if ((v.rule === "H-05" || v.rule === "H-11") && ruleJournal !== "GEN") continue;
    if (v.rule === "H-08") continue; // Handled cleanly by checkPeriodState() so PERIOD_LOCKED vs PERIOD_SOFT_CLOSED stays accurate

    if (v.rule === "H-01" || v.rule === "H-02" || v.rule === "H-03") {
      out.push({ code: "UNBALANCED", detail: v.message, ...(v.line ? { at: `lines.${v.line - 1}` } : {}) });
    } else if (v.rule === "H-04") {
      const code = /group/i.test(v.message) ? "ACCOUNT_IS_GROUP" : "ACCOUNT_NOT_FOUND";
      out.push({ code, detail: v.message, ...(v.line ? { at: `lines.${v.line - 1}` } : {}) });
    } else if (v.rule === "H-05" || v.rule === "H-11") {
      const acc = v.accountId ? facts.accounts.get(v.accountId) : undefined;
      const cls = acc?.accountClass && isAccountClassId(acc.accountClass) ? getAccountClass(acc.accountClass) : undefined;
      const isControl = cls && (CONTROL_ROLES.has(cls.controlRole) || cls.manualPosting !== "ALLOWED");
      out.push({
        code: isControl ? "CONTROL_ACCOUNT_DIRECT" : "UNBALANCED",
        detail: v.message,
        ...(v.line ? { at: `lines.${v.line - 1}` } : {}),
      });
    } else {
      out.push({ code: "UNBALANCED", detail: `${v.rule}: ${v.message}`, ...(v.line ? { at: `lines.${v.line - 1}` } : {}) });
    }
  }

  // Also explicitly block direct manual posting on control accounts even when `postedBy` includes "manual" (e.g. AR/AP/Tax ADJUSTMENT_ONLY)
  if (ruleJournal === "GEN") {
    lines.forEach((l, i) => {
      const acc = facts.accounts.get(String(l.accountId));
      if (!acc?.accountClass || !isAccountClassId(acc.accountClass)) return;
      const cls = getAccountClass(acc.accountClass);
      if (CONTROL_ROLES.has(cls.controlRole)) {
        const already = out.some((e) => e.code === "CONTROL_ACCOUNT_DIRECT" && e.at === `lines.${i}`);
        if (!already) {
          out.push({
            code: "CONTROL_ACCOUNT_DIRECT",
            detail: `${acc.name} is a ${cls.controlRole} control account and can only be posted through a business-event rule.`,
            at: `lines.${i}`,
          });
        }
      }
    });
  }

  return out;
}

// ─── Main entrypoints ─────────────────────────────────────────────

export async function postEvent(ctx: PostEventContext, event: BusinessEventInput): Promise<PostResult> {
  const version = event.version ?? 1;
  if (!ctx.tenantId || !event?.type || !event?.docId || typeof event.payload !== "object" || event.payload === null) {
    return fail([{ code: "PAYLOAD_INVALID", detail: "postEvent requires tenantId, type, docId and a payload object." }]);
  }

  // 1. Validate registered zod schema for (event.type, version)
  const schema = PAYLOAD_SCHEMAS.get(`${event.type}@${version}`);
  if (schema) {
    const parsed = schema.safeParse(event.payload);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      const at = first?.path?.length ? `payload.${first.path.join(".")}` : "payload";
      return fail([{
        code: "PAYLOAD_INVALID",
        detail: parsed.error.issues.map((i) => `${i.path.join(".") || "payload"}: ${i.message}`).join("; "),
        at,
      }]);
    }
  }

  await ensureLedgerStoreReady();
  await ensureDefaultPostingRules(ctx.session ?? null);

  const key = idempotencyKeyFor(ctx.tenantId, event);
  const payloadHash = hashEventPayload(event);

  // 2. Idempotency check
  const existing = await JournalEntry.findOne(
    { tenantId: ctx.tenantId, idempotencyKey: key },
    "_id header.name lineIds ruleId payloadHash",
    { session: ctx.session ?? undefined },
  ).lean<any>();
  if (existing) {
    if (existing.payloadHash && existing.payloadHash !== payloadHash) {
      return fail([{ code: "DUPLICATE", detail: `Event key "${key}" already posted with a different payload.`, at: "docId" }]);
    }
    return { ok: true, entryId: existing._id, number: existing.header.name, lines: existing.lineIds, ruleId: existing.ruleId ?? null, deduped: true };
  }

  // 3. Resolve rule: tenant override wins, then platform '*', sorted by highest version
  const candidates = await PostingRule.find(
    { eventType: event.type, active: true, tenantId: { $in: [ctx.tenantId, "*"] } },
    null,
    { session: ctx.session ?? undefined },
  )
    .sort({ version: -1 })
    .lean<IPostingRule[]>();

  if (!candidates.length) {
    return fail([{ code: "NO_RULE", detail: `No active posting rule found for "${event.type}".`, at: "type" }]);
  }

  const orderedCandidates = [
    ...candidates.filter((r) => r.tenantId === ctx.tenantId),
    ...candidates.filter((r) => r.tenantId === "*"),
  ];

  let matchedRule: IPostingRule | null = null;
  let expanded: ExpandedRuleLine[] = [];
  for (const rule of orderedCandidates) {
    const res = expandPostingRule(rule, event.payload);
    if (res.matched) {
      matchedRule = rule;
      expanded = res.lines;
      break;
    }
  }
  if (!matchedRule) {
    return fail([{ code: "RULE_CONDITION_FALSE", detail: `No active rule condition matched for "${event.type}".`, at: "payload" }]);
  }

  // 4. Expand lines, resolve accounts, append rounding <= ₹1 when needed
  const mapping = JOURNAL_MAP[matchedRule.journal];
  const eventOrigin: JournalOrigin =
    matchedRule.journal === "BNK" && event.type.startsWith("sales.")
      ? "sales"
      : matchedRule.journal === "BNK" && event.type.startsWith("purchase.")
        ? "purchase"
        : mapping.origin;
  const eventDate = event.occurredAt instanceof Date ? event.occurredAt : new Date(event.occurredAt);
  if (Number.isNaN(eventDate.getTime())) {
    return fail([{ code: "PAYLOAD_INVALID", detail: "occurredAt must be a valid date.", at: "occurredAt" }]);
  }

  const errors: PostErrorItem[] = [];
  const { lines: resolvedLines, errors: accErrors } = await resolveExpandedAccounts(ctx.tenantId, expanded, ctx.session ?? null);
  errors.push(...accErrors);

  // Rounding push to role `rounding` when line math differs within ₹1 (100 paise)
  if (!accErrors.length && resolvedLines.length >= 2) {
    const drMinor = resolvedLines.reduce((s, l) => s + toMinor(l.debit), 0);
    const crMinor = resolvedLines.reduce((s, l) => s + toMinor(l.credit), 0);
    const diff = drMinor - crMinor;
    if (diff !== 0 && Math.abs(diff) <= 100) {
      const roundingRes = await resolveRoleAccounts(ctx.tenantId, ["rounding"], { session: ctx.session ?? null, persist: false }).catch(() => new Map());
      const roundingAcc = roundingRes.get("rounding");
      if (roundingAcc) {
        const absRupees = Number((Math.abs(diff) / 100).toFixed(2));
        resolvedLines.push({
          accountId: roundingAcc._id,
          label: "Rounding adjustment",
          debit: diff < 0 ? absRupees : 0,
          credit: diff > 0 ? absRupees : 0,
        });
      }
    }
  }

  // 5. Run currency, tax, period, SoD, and posting-guard checks (collect all errors)
  const fxError = await checkCurrency(ctx.tenantId, event.payload, eventDate, ctx.session ?? null);
  if (fxError) errors.push(fxError);
  errors.push(...checkTaxRules(event.payload, eventDate));

  const { errors: periodErrors, softClosedOverride } = await checkPeriodState(ctx.tenantId, eventOrigin, eventDate, ctx.actor, ctx.session ?? null);
  errors.push(...periodErrors);

  const sodError = checkSod(matchedRule, event, ctx.actor);
  if (sodError) errors.push(sodError);

  if (resolvedLines.length < 2) {
    errors.push({ code: "UNBALANCED", detail: "A posted journal requires at least two non-zero lines.", at: "lines" });
  } else {
    const payrollRunId =
      event.payload.payrollRunId
        ? String(event.payload.payrollRunId)
        : matchedRule.journal === "PAY" && mongoose.isValidObjectId(event.docId)
          ? String(event.docId)
          : undefined;
    const facts = await loadGuardFacts(
      {
        date: eventDate,
        origin: eventOrigin,
        voucherType: mapping.voucherType,
        ...(payrollRunId ? { payrollRunId } : {}),
        lines: resolvedLines.map((l) => ({
          accountId: String(l.accountId),
          debitMinor: toMinor(l.debit),
          creditMinor: toMinor(l.credit),
          partyId: l.partnerId ? String(l.partnerId) : null,
          dimensions: l.dimensions,
        })),
      },
      { tenantId: ctx.tenantId, session: ctx.session ?? null },
    );
    errors.push(...mapGuardViolations(eventOrigin, resolvedLines, facts, matchedRule.journal, payrollRunId));
  }

  const blocking = ctx.dryRun && ctx.hypothetical ? errors.filter((e) => !e.detail.startsWith("H-06")) : errors;
  if (blocking.length) return fail(blocking);

  const warnings = softClosedOverride ? ["Posted to soft-closed period with finance.close.override."] : undefined;
  if (ctx.dryRun) {
    return {
      ok: true,
      entryId: new mongoose.Types.ObjectId(),
      number: "PREVIEW",
      lines: resolvedLines,
      ruleId: matchedRule._id as mongoose.Types.ObjectId,
      ...(warnings ? { warnings } : {}),
    };
  }

  // 6 & 7. Write in one transaction + emit ledger.entry.posted after commit
  const runWrite = async (tx: PostingTx | null): Promise<PostResult> => {
    const session = tx?.session ?? null;
    const payrollRunId =
      event.payload.payrollRunId
        ? String(event.payload.payrollRunId)
        : matchedRule!.journal === "PAY" && mongoose.isValidObjectId(event.docId)
          ? String(event.docId)
          : undefined;
    const entry = await createPostedJournalEntry(
      {
        tenantId: ctx.tenantId,
        origin: eventOrigin,
        voucherType: mapping.voucherType,
        header: {
          date: eventDate,
          journalType: mapping.journalType,
          ref: event.docNumber || String(event.payload.docNumber ?? event.docId),
        },
        lineIds: resolvedLines,
        ...(mongoose.isValidObjectId(ctx.actor.id) ? { createdBy: ctx.actor.id } : {}),
        ...(payrollRunId && mongoose.isValidObjectId(payrollRunId) ? { payrollRunId } : {}),
        idempotencyKey: key,
        payloadHash,
        ruleId: matchedRule!._id as mongoose.Types.ObjectId,
        ruleVersion: matchedRule!.version,
        source: {
          eventId: event.eventId,
          eventType: event.type,
          module: event.module ?? eventOrigin,
          docId: String(event.docId),
          docNumber: event.docNumber || (event.payload.docNumber ? String(event.payload.docNumber) : undefined),
        },
        actors: {
          ...(event.actors?.requestedBy ? { requestedBy: event.actors.requestedBy } : {}),
          ...(event.actors?.approvedBy ? { approvedBy: event.actors.approvedBy } : {}),
          postedBy: event.actors?.postedBy ?? { kind: ctx.actor.kind, id: ctx.actor.id, name: ctx.actor.name },
        },
        ...(event.proposalId && mongoose.isValidObjectId(event.proposalId) ? { proposalId: event.proposalId } : {}),
      },
      tx,
      {
        emitEvent: false,
        skipPostingRuleBlock: matchedRule!.journal !== "GEN",
        isAgent: event.actors?.postedBy?.kind === "agent" || event.actors?.requestedBy?.kind === "agent",
      },
    );

    if (event.eventId && mongoose.isValidObjectId(event.eventId)) {
      await AiEvent.updateOne(
        { _id: event.eventId, tenantId: ctx.tenantId, stream: "business" },
        { $set: { "consumers.posting": "done" }, $addToSet: { deliveredTo: "posting" } },
        { session: session ?? undefined },
      );
    }

    const emitAfterCommit = async () => {
      const debitTotalMinor = resolvedLines.reduce((s, l) => s + toMinor(l.debit), 0);
      const creditTotalMinor = resolvedLines.reduce((s, l) => s + toMinor(l.credit), 0);
      await enqueueBusinessEvent({
        tenantId: ctx.tenantId,
        eventKey: "ledger.entry.posted",
        idempotencyKey: `ledger.entry.posted:${String(entry._id)}`,
        payload: {
          version: 1,
          entryId: String(entry._id),
          number: entry.header.name,
          eventType: event.type,
          docId: String(event.docId),
          debitTotalMinor,
          creditTotalMinor,
          occurredAt: new Date().toISOString(),
        },
      }).catch(() => {});
    };
    if (tx) tx.afterCommit.push(emitAfterCommit);
    else await emitAfterCommit();

    return {
      ok: true,
      entryId: entry._id as mongoose.Types.ObjectId,
      number: entry.header.name,
      lines: entry.lineIds,
      ruleId: matchedRule!._id as mongoose.Types.ObjectId,
      ...(warnings ? { warnings } : {}),
    };
  };

  try {
    if (ctx.session) {
      const tx: PostingTx = { session: ctx.session, afterCommit: [] };
      const res = await runWrite(tx);
      for (const eff of tx.afterCommit) await eff();
      return res;
    }
    return await runFinancialTransaction((tx) => runWrite(tx));
  } catch (err: any) {
    if (err?.code === 11000) {
      const raced = await JournalEntry.findOne({ tenantId: ctx.tenantId, idempotencyKey: key }, "_id header.name lineIds ruleId payloadHash").lean<any>();
      if (raced) {
        if (raced.payloadHash && raced.payloadHash !== payloadHash) {
          return fail([{ code: "DUPLICATE", detail: `Event key "${key}" already posted with a different payload.`, at: "docId" }]);
        }
        return { ok: true, entryId: raced._id, number: raced.header.name, lines: raced.lineIds, ruleId: raced.ruleId ?? null, deduped: true };
      }
    }
    throw err;
  }
}

export async function preview(ctx: Omit<PostEventContext, "dryRun">, event: BusinessEventInput): Promise<PostResult> {
  return postEvent({ ...ctx, dryRun: true }, event);
}

export async function reverseEntry(
  ctx: PostEventContext,
  entryId: mongoose.Types.ObjectId | string,
  reason: string,
  date: Date = new Date(),
): Promise<PostResult> {
  if (!reason || !reason.trim()) {
    return fail([{ code: "PAYLOAD_INVALID", detail: "A reason is required to reverse a journal entry.", at: "reason" }]);
  }
  if (!mongoose.isValidObjectId(entryId)) {
    return fail([{ code: "PAYLOAD_INVALID", detail: "Valid entryId is required.", at: "entryId" }]);
  }
  await ensureLedgerStoreReady();

  const orig = await JournalEntry.findOne({ _id: entryId, tenantId: ctx.tenantId }, "origin status isReversed").session(ctx.session ?? null).lean<any>();
  if (!orig || orig.status !== DOCUMENT_STATUS.POSTED) {
    return fail([{ code: "PAYLOAD_INVALID", detail: "Only posted journal entries in this workspace can be reversed.", at: "entryId" }]);
  }
  if (orig.isReversed) {
    return fail([{ code: "DUPLICATE", detail: "This journal entry has already been reversed.", at: "entryId" }]);
  }

  const origin = (orig.origin || "manual") as JournalOrigin;
  const { errors } = await checkPeriodState(ctx.tenantId, origin, date, ctx.actor, ctx.session ?? null);
  if (errors.length) return fail(errors);

  const runReverse = async (tx: PostingTx | null): Promise<PostResult> => {
    const rev = await reverseJournal(
      ctx.tenantId,
      entryId,
      { date, ref: reason.trim(), createdBy: ctx.actor.id },
      tx,
    );
    if (!rev) return fail([{ code: "DUPLICATE", detail: "This journal entry has already been reversed.", at: "entryId" }]);
    return { ok: true, entryId: rev._id as mongoose.Types.ObjectId, number: rev.header.name, lines: rev.lineIds, ruleId: null };
  };

  if (ctx.session) {
    const tx: PostingTx = { session: ctx.session, afterCommit: [] };
    return runReverse(tx);
  }
  return supportsTransactions() ? runFinancialTransaction(runReverse) : runReverse(null);
}
