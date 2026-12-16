/**
 * Map an account's legacy type to an account class (PRD §66.4 migration step 1, §67.2).
 *
 * Legacy accounts carry either the Odoo-style `account_type` enum (lib/accounting/coa-seeder.ts)
 * or a user/seeded AccountType with a name and segment (lib/accounting/coa-feature-seeder.ts).
 * The type decides the bucket; the account name refines it where the bucket is broad
 * ("Other Current Liability" holds TDS payable, salaries payable and accruals alike).
 *
 * Used by the Account model for new accounts created without a class (ACC-02) and by the
 * classification script (ACC-07), which reports `source` so people review name-based guesses.
 */
import type { AccountClassId } from "./registry";

export type InferenceSource = "type" | "name";
export interface ClassInference {
  accountClass: AccountClassId;
  source: InferenceSource;
  /** The broad type's default class: no name rule refined it (ACC-07 reports it with lower confidence). */
  broad?: true;
}
export interface LegacyAccountShape {
  account_type?: string | null;
  type?: string | null; // raw legacy `type` string stored by older imports/seeds
  typeName?: string | null; // AccountType.name
  typeSegment?: string | null; // AccountType.segment
  name?: string | null; // account name (legacy `name` or `accountName`)
}

type Bucket =
  | "cash_or_bank"
  | "current_asset"
  | "non_current_asset"
  | "fixed_asset"
  | "current_liability"
  | "non_current_liability"
  | "equity"
  | "income"
  | "expense";

// Name refinements per bucket, first match wins.
const NAME_RULES: Partial<Record<Bucket, Array<[RegExp, AccountClassId]>>> = {
  cash_or_bank: [[/\bcash\b|petty|undeposited/i, "cash"]],
  current_asset: [
    [/stock|inventor/i, "inventory"],
    [/\b(gst|cgst|sgst|igst|tds|tcs|input tax|tax receivable|advance tax)\b/i, "tax_input"],
    [/prepaid|prepayment/i, "prepaid"],
    [/advance to (supplier|vendor)|supplier advance|vendor advance/i, "advance_to_supplier"],
    [/accrued income|unbilled|contract asset/i, "accrued_income"],
    [/receivable|debtor/i, "trade_receivable"],
  ],
  non_current_asset: [
    [/deferred tax asset/i, "deferred_tax_asset"],
  ],
  fixed_asset: [
    [/accumulated|depreciation/i, "accumulated_depreciation"],
    [/intangible|goodwill|patent|trademark|copyright|software/i, "intangible"],
    [/work.in.progress|cwip/i, "cwip"],
  ],
  current_liability: [
    [/deferred tax liab/i, "deferred_tax_liability"],
    [/\bstatutory deduction/i, "tax_output"],
    [/\b(gst|cgst|sgst|igst|tds|tcs|tax|duty)\b/i, "tax_output"],
    [/opening balance/i, "opening_difference"],
    [/salar|wage|payroll|\bpf\b|\besi\b|employee|staff|reimburse|\bdeduction/i, "employee_payable"],
    [/advance from|customer advance|unearned|deferred income|contract liability/i, "customer_advance"],
    [/provision/i, "provision"],
    [/loan|borrowing|overdraft|credit card/i, "borrowing"],
    [/payable|creditor/i, "trade_payable"],
  ],
  non_current_liability: [
    [/deferred tax liab/i, "deferred_tax_liability"],
  ],
  equity: [
    [/opening balance/i, "opening_difference"],
    [/\bdividend/i, "dividend"],
    [/retained|profit and loss|surplus|current year earnings/i, "retained_earnings"],
    [/drawing|distribution/i, "drawings"],
    [/reserve/i, "reserves"],
  ],
  expense: [
    [/\bcontract asset|accrued income|unbilled revenue/i, "accrued_income"],
    [/salar|wage|payroll|staff|employee|\bpf\b|\besi\b|bonus|gratuity/i, "employee_cost"],
    [/depreciation|amortis|amortiz/i, "depreciation_expense"],
    [/interest|finance charge|loan processing/i, "finance_cost"],
    [/cost of goods|cogs|purchase|material|raw/i, "material_cost"],
    [/income tax|current tax|deferred tax/i, "tax_expense"],
  ],
  income: [[/interest income|dividend|other income|gain/i, "other_income"]],
};

const BUCKET_DEFAULT: Record<Bucket, AccountClassId> = {
  cash_or_bank: "bank",
  current_asset: "other_receivable",
  non_current_asset: "investment",
  fixed_asset: "ppe",
  current_liability: "accrued_expense",
  non_current_liability: "borrowing",
  equity: "share_capital",
  income: "revenue",
  expense: "other_expense",
};

// Exact legacy enum → class (no name needed), or → bucket (name refines).
const ACCOUNT_TYPE_MAP: Record<string, AccountClassId | Bucket | null> = {
  asset_receivable: "trade_receivable",
  asset_cash: "cash_or_bank",
  asset_current: "current_asset",
  asset_non_current: "non_current_asset",
  asset_prepayments: "prepaid",
  asset_fixed: "fixed_asset",
  liability_payable: "trade_payable",
  liability_credit_card: "borrowing",
  liability_current: "current_liability",
  liability_non_current: "non_current_liability",
  equity: "equity",
  equity_unaffected: "retained_earnings",
  income: "income",
  income_other: "other_income",
  expense: "expense",
  expense_depreciation: "depreciation_expense",
  expense_direct_cost: "material_cost",
  off_balance: null, // no meaning to carry over: a person must choose
};

// AccountType names seeded by coa-feature-seeder.ts, then segments as a fallback.
const TYPE_NAME_MAP: Record<string, AccountClassId | Bucket> = {
  "accounts payable": "trade_payable",
  "accounts receivable": "trade_receivable",
  "accruals and deferred income": "accrued_expense",
  bank: "bank",
  cash: "cash",
  "called-up share capital not paid": "other_receivable",
  "cost of goods sold": "material_cost",
  "credit card": "borrowing",
  "deferred tax asset": "deferred_tax_asset",
  "deferred tax liability": "deferred_tax_liability",
  asset: "current_asset", // bare top-level group names (ACC-03 AccountType segments)
  assets: "current_asset",
  "current asset": "current_asset",
  "current assets": "current_asset",
  equity: "equity",
  expense: "expense",
  expenses: "expense",
  "operating expense": "expense",
  "operating expenses": "expense",
  "fixed asset": "fixed_asset",
  "fixed assets": "fixed_asset",
  income: "income",
  revenue: "income",
  revenues: "income",
  "intangible asset": "intangible",
  liability: "current_liability",
  liabilities: "current_liability",
  "current liability": "current_liability",
  "current liabilities": "current_liability",
  "non current asset": "non_current_asset",
  "non current assets": "non_current_asset",
  "non current liability": "non_current_liability",
  "non current liabilities": "non_current_liability",
  cogs: "material_cost",
  "cost of sales": "material_cost",
  "other asset": "deposit",
  "other current asset": "current_asset",
  "other current liability": "current_liability",
  "other expense": "other_expense",
  "other income": "other_income",
  "other liability": "current_liability",
  "overseas tax payable": "tax_output",
  "payment clearing account": "other_receivable",
  "staff cost": "employee_cost",
  stock: "inventory",
  "cash and cash equivalents": "cash_or_bank",
};

const BUCKETS = new Set<string>(Object.keys(BUCKET_DEFAULT));

function resolve(target: AccountClassId | Bucket, name: string): ClassInference {
  if (!BUCKETS.has(target)) return { accountClass: target as AccountClassId, source: "type" };
  const bucket = target as Bucket;
  const hit = (NAME_RULES[bucket] ?? []).find(([re]) => re.test(name));
  return hit ? { accountClass: hit[1], source: "name" } : { accountClass: BUCKET_DEFAULT[bucket], source: "type", broad: true };
}

export function inferAccountClass(account: LegacyAccountShape): ClassInference | null {
  const name = String(account.name ?? "");
  if (account.account_type) {
    const target = ACCOUNT_TYPE_MAP[account.account_type];
    if (target) return resolve(target, name);
    if (target === null) return null;
  }
  if (account.type) {
    const norm = String(account.type).trim().toLowerCase();
    const target = ACCOUNT_TYPE_MAP[norm] !== undefined ? ACCOUNT_TYPE_MAP[norm] : TYPE_NAME_MAP[norm];
    if (target) return resolve(target, name);
    if (target === null) return null;
  }
  for (const key of [account.typeName, account.typeSegment]) {
    const target = key ? TYPE_NAME_MAP[key.trim().toLowerCase()] : undefined;
    if (target) return resolve(target, name);
  }
  return null;
}
