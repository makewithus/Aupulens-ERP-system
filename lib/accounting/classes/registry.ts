/**
 * Account class registry (PRD §66 ACC-01, §67.2 / §67.2b / §67.3; India pack, Schedule III Division II).
 *
 * Every account has exactly one class; the class is the only meaning-bearing choice a user makes.
 * It fixes nature, element, normal balance, code block, who may post, the statement and cash-flow
 * placement, the rules the posting guard applies (§66.3) and year-end treatment.
 * Pure data: no I/O. A tenant may tighten a profile but never loosen a hard rule (§66.2).
 */

export const REGISTRY_VERSION = 1;

export type AccountElement = "ASSET" | "LIABILITY" | "EQUITY" | "INCOME" | "EXPENSE";
export type AccountNature = "REAL" | "PERSONAL" | "NOMINAL" | "SYSTEM";
/** PARENT is allowed only for the `group` class: groups take their parent's balance side. */
export type NormalBalance = "DEBIT" | "CREDIT" | "PARENT";
export type AccountTerm = "CURRENT" | "NON_CURRENT" | "SPLIT_BY_MATURITY" | "NA";
export type PlLayer =
  | "REVENUE"
  | "COGS"
  | "OPEX"
  | "D_AND_A"
  | "OTHER_INCOME"
  | "FINANCE"
  | "EXCEPTIONAL"
  | "TAX"
  | "OCI";
export type ControlRole = "NONE" | "AR" | "AP" | "BANK" | "TAX" | "INVENTORY" | "FIXED_ASSET" | "SUSPENSE";
export type PartyType = "customer" | "vendor" | "employee";
// §67.2 lists the five cash-flow values; OPERATING is added for P&L classes that reach cash flow
// through profit (indirect method), which the §67.2b table describes as "Operating".
export type CashFlowSection = "CASH" | "OPERATING" | "OPERATING_WC" | "OPERATING_NONCASH" | "INVESTING" | "FINANCING" | "NONE";
/** §66.2 manualPosting: ADJUSTMENT_ONLY = manual lines only as tagged adjustments with reason and party. */
export type ManualPosting = "ALLOWED" | "ADJUSTMENT_ONLY" | "BLOCKED";
/** §66.1 balance floor: cash may never go below zero (H-09); bank below -overdraft_limit is soft rule S-07. */
export type BalanceFloor = "ZERO" | "OVERDRAFT_LIMIT" | null;
/** CLOSE_TO_OCI_RESERVE: Ind AS OCI items close to the OCI reserve (`reserves`, subtype OCI), not retained earnings (§67.2b). */
export type YearEnd = "CARRY_FORWARD" | "CLOSE_TO_RETAINED_EARNINGS" | "CLOSE_TO_CAPITAL" | "CLOSE_TO_OCI_RESERVE" | "MUST_BE_ZERO" | "NA";
/** Soft rules from §66.3 that are decided per class; journal-level soft rules (S-02, S-03, S-05, S-06) are not listed here. */
export type ClassSoftRule = "S-01" | "S-04" | "S-07";

/** Modules allowed to post to a class (§67.2b "Posted by"). The guard refuses a line from any other origin (§66.3 H-05). */
export type SourceModule =
  | "manual"
  | "sales"
  | "purchase"
  | "banking"
  | "payroll"
  | "expenses"
  | "inventory"
  | "fixed_assets"
  | "depreciation"
  | "tax"
  | "revenue_recognition"
  | "projects"
  | "manufacturing"
  | "logistics"
  | "crm"
  | "lease"
  | "loan"
  | "period_close"
  | "year_end_close"
  | "opening_balance"
  | "posting_guard";

/** Statement layouts. Only India Division II is specified so far; §62 adds Division I, US GAAP and MIS. */
export type LayoutId = "IN_DIV2";

export type AccountClassId =
  | "cash"
  | "bank"
  | "trade_receivable"
  | "ecl_allowance"
  | "advance_to_supplier"
  | "prepaid"
  | "accrued_income"
  | "other_receivable"
  | "tax_input"
  | "inventory"
  | "investment"
  | "ppe"
  | "accumulated_depreciation"
  | "cwip"
  | "intangible"
  | "intangible_under_development"
  | "right_of_use_asset"
  | "investment_property"
  | "deposit"
  | "loan_given"
  | "intercompany"
  | "deferred_tax_asset"
  | "trade_payable"
  | "capital_creditor"
  | "customer_advance"
  | "tax_output"
  | "current_tax"
  | "employee_payable"
  | "accrued_expense"
  | "deposit_received"
  | "provision"
  | "borrowing"
  | "lease_liability"
  | "deferred_tax_liability"
  | "share_capital"
  | "reserves"
  | "retained_earnings"
  | "drawings"
  | "dividend"
  | "revenue"
  | "other_income"
  | "material_cost"
  | "inventory_change"
  | "employee_cost"
  | "finance_cost"
  | "depreciation_expense"
  | "other_expense"
  | "tax_expense"
  | "exceptional_item"
  | "oci_item"
  | "suspense"
  | "opening_difference"
  | "group";

export interface AccountClassDef {
  id: AccountClassId;
  label: string;
  element: AccountElement | null; // null only for group (takes its parent's)
  nature: AccountNature | null; // null only for group
  normalBalance: NormalBalance;
  contraOf?: AccountClassId;
  defaultTerm: AccountTerm;
  /** §67.11.5: P&L layer on INCOME/EXPENSE classes for deterministic Management view subtotals. */
  plLayer?: PlLayer;
  controlRole: ControlRole;
  partyType: PartyType | null;
  /** 2-digit code blocks (§67.3); the first is the default. Empty for group (any block). */
  codeBlocks: string[];
  /** Statement line per layout (§67.2b). Interim path labels until §62 assigns line ids. */
  statementLines: Record<LayoutId, string>;
  cashFlow: CashFlowSection;
  postedBy: SourceModule[];
  manualPosting: ManualPosting;
  /** Manual lines need an approver (§67.2b "Manual with approval"). */
  manualNeedsApproval: boolean;
  balanceFloor: BalanceFloor;
  softRules: ClassSoftRule[];
  yearEnd: YearEnd;
  isPosting: boolean; // false only for group
}

type Def = Omit<AccountClassDef, "id">;

// Defaults shared by most classes; each entry below states only what differs.
const base: Pick<Def, "controlRole" | "partyType" | "manualPosting" | "manualNeedsApproval" | "balanceFloor" | "softRules" | "isPosting"> = {
  controlRole: "NONE",
  partyType: null,
  manualPosting: "ALLOWED",
  manualNeedsApproval: false,
  balanceFloor: null,
  softRules: ["S-01"],
  isPosting: true,
};

const real = (normalBalance: "DEBIT" | "CREDIT") => ({ nature: "REAL" as const, normalBalance });
const personal = (normalBalance: "DEBIT" | "CREDIT") => ({ nature: "PERSONAL" as const, normalBalance });
const nominal = (normalBalance: "DEBIT" | "CREDIT") => ({ nature: "NOMINAL" as const, normalBalance });
const div2 = (line: string) => ({ IN_DIV2: line });

const DEFS: Record<AccountClassId, Def> = {
  // ── Current and non-current assets ──
  cash: {
    ...base, ...real("DEBIT"), label: "Cash", element: "ASSET", defaultTerm: "CURRENT", codeBlocks: ["11"],
    statementLines: div2("BS › Current assets › Cash and cash equivalents"), cashFlow: "CASH",
    postedBy: ["sales", "expenses", "banking", "manual"], balanceFloor: "ZERO", softRules: ["S-01", "S-04"],
    yearEnd: "CARRY_FORWARD",
  },
  bank: {
    ...base, ...real("DEBIT"), label: "Bank", element: "ASSET", defaultTerm: "CURRENT", codeBlocks: ["11"], controlRole: "BANK",
    // A credit balance is shown under Current liabilities › Borrowings (overdraft) at the reporting date.
    statementLines: div2("BS › Current assets › Cash and cash equivalents"), cashFlow: "CASH",
    postedBy: ["banking", "sales", "purchase", "payroll", "expenses", "logistics", "tax", "manual"], balanceFloor: "OVERDRAFT_LIMIT",
    softRules: ["S-07"], yearEnd: "CARRY_FORWARD",
  },
  trade_receivable: {
    ...base, ...personal("DEBIT"), label: "Trade receivables", element: "ASSET", defaultTerm: "SPLIT_BY_MATURITY", codeBlocks: ["11"],
    controlRole: "AR", partyType: "customer", statementLines: div2("BS › Current assets › Trade receivables"),
    cashFlow: "OPERATING_WC", postedBy: ["sales", "manual"], manualPosting: "ADJUSTMENT_ONLY", yearEnd: "CARRY_FORWARD",
  },
  ecl_allowance: {
    ...base, ...real("CREDIT"), label: "Expected credit loss allowance", element: "ASSET", contraOf: "trade_receivable",
    defaultTerm: "CURRENT", codeBlocks: ["11"], statementLines: div2("BS › Current assets › Trade receivables (netted)"),
    cashFlow: "OPERATING_NONCASH", postedBy: ["period_close"], manualPosting: "BLOCKED", yearEnd: "CARRY_FORWARD",
  },
  advance_to_supplier: {
    ...base, ...personal("DEBIT"), label: "Advances to suppliers", element: "ASSET", defaultTerm: "SPLIT_BY_MATURITY", codeBlocks: ["11"],
    partyType: "vendor", statementLines: div2("BS › Current assets › Other current assets"), cashFlow: "OPERATING_WC",
    postedBy: ["purchase", "manual"], manualPosting: "ADJUSTMENT_ONLY", yearEnd: "CARRY_FORWARD",
  },
  prepaid: {
    ...base, ...personal("DEBIT"), label: "Prepaid expenses", element: "ASSET", defaultTerm: "SPLIT_BY_MATURITY", codeBlocks: ["11"],
    statementLines: div2("BS › Current assets › Other current assets"), cashFlow: "OPERATING_WC",
    postedBy: ["purchase", "period_close"], manualPosting: "BLOCKED", yearEnd: "CARRY_FORWARD",
  },
  accrued_income: {
    ...base, ...personal("DEBIT"), label: "Accrued income (contract asset)", element: "ASSET", defaultTerm: "SPLIT_BY_MATURITY",
    codeBlocks: ["11"], statementLines: div2("BS › Current assets › Other current assets"), cashFlow: "OPERATING_WC",
    postedBy: ["revenue_recognition", "projects"], manualPosting: "BLOCKED", yearEnd: "CARRY_FORWARD",
  },
  other_receivable: {
    ...base, ...personal("DEBIT"), label: "Other receivables", element: "ASSET", defaultTerm: "SPLIT_BY_MATURITY", codeBlocks: ["11"],
    statementLines: div2("BS › Current assets › Other current financial assets"), cashFlow: "OPERATING_WC",
    postedBy: ["expenses", "payroll", "manual"], yearEnd: "CARRY_FORWARD",
  },
  tax_input: {
    ...base, ...personal("DEBIT"), label: "Tax receivable (GST input, TDS receivable, advance tax)", element: "ASSET", defaultTerm: "SPLIT_BY_MATURITY",
    codeBlocks: ["11"], controlRole: "TAX", statementLines: div2("BS › Current assets › Other current assets"),
    cashFlow: "OPERATING_WC", postedBy: ["purchase", "sales", "banking", "payroll", "expenses", "logistics", "tax", "manual"], manualPosting: "ADJUSTMENT_ONLY", yearEnd: "CARRY_FORWARD",
  },
  inventory: {
    ...base, ...real("DEBIT"), label: "Inventories", element: "ASSET", defaultTerm: "CURRENT", codeBlocks: ["11"],
    controlRole: "INVENTORY", statementLines: div2("BS › Current assets › Inventories"), cashFlow: "OPERATING_WC",
    postedBy: ["inventory", "manufacturing", "purchase", "logistics", "projects"], manualPosting: "BLOCKED", yearEnd: "CARRY_FORWARD",
  },
  investment: {
    ...base, ...real("DEBIT"), label: "Investments", element: "ASSET", defaultTerm: "SPLIT_BY_MATURITY", codeBlocks: ["12", "11"],
    statementLines: div2("BS › Investments (current or non-current by term)"), cashFlow: "INVESTING",
    postedBy: ["banking", "manual"], manualNeedsApproval: true, yearEnd: "CARRY_FORWARD",
  },
  ppe: {
    ...base, ...real("DEBIT"), label: "Property, plant and equipment", element: "ASSET", defaultTerm: "NON_CURRENT",
    codeBlocks: ["12"], controlRole: "FIXED_ASSET", statementLines: div2("BS › Non-current assets › Property, plant and equipment"),
    cashFlow: "INVESTING", postedBy: ["fixed_assets", "manual"], manualPosting: "ADJUSTMENT_ONLY", yearEnd: "CARRY_FORWARD",
  },
  accumulated_depreciation: {
    ...base, ...real("CREDIT"), label: "Accumulated depreciation", element: "ASSET", contraOf: "ppe", defaultTerm: "NON_CURRENT",
    codeBlocks: ["12"], controlRole: "FIXED_ASSET",
    statementLines: div2("BS › Non-current assets › Property, plant and equipment (netted)"), cashFlow: "OPERATING_NONCASH",
    postedBy: ["depreciation", "fixed_assets"], manualPosting: "BLOCKED", yearEnd: "CARRY_FORWARD",
  },
  cwip: {
    ...base, ...real("DEBIT"), label: "Capital work-in-progress", element: "ASSET", defaultTerm: "NON_CURRENT", codeBlocks: ["12"],
    statementLines: div2("BS › Non-current assets › Capital work-in-progress"), cashFlow: "INVESTING",
    postedBy: ["purchase", "projects", "manufacturing"], manualPosting: "BLOCKED", yearEnd: "CARRY_FORWARD",
  },
  intangible: {
    ...base, ...real("DEBIT"), label: "Intangible assets", element: "ASSET", defaultTerm: "NON_CURRENT", codeBlocks: ["12"],
    controlRole: "FIXED_ASSET", statementLines: div2("BS › Non-current assets › Intangible assets"), cashFlow: "INVESTING",
    postedBy: ["fixed_assets"], manualPosting: "BLOCKED", yearEnd: "CARRY_FORWARD",
  },
  intangible_under_development: {
    ...base, ...real("DEBIT"), label: "Intangible assets under development", element: "ASSET", defaultTerm: "NON_CURRENT", codeBlocks: ["12"],
    statementLines: div2("BS › Non-current assets › Intangible assets under development"), cashFlow: "INVESTING",
    postedBy: ["purchase", "projects", "fixed_assets"], manualPosting: "BLOCKED", yearEnd: "CARRY_FORWARD",
  },
  right_of_use_asset: {
    ...base, ...real("DEBIT"), label: "Right-of-use assets (Ind AS 116 only)", element: "ASSET", defaultTerm: "NON_CURRENT", codeBlocks: ["12"],
    statementLines: div2("BS › Non-current assets › Right-of-use assets"), cashFlow: "INVESTING",
    postedBy: ["lease", "fixed_assets"], manualPosting: "BLOCKED", yearEnd: "CARRY_FORWARD",
  },
  investment_property: {
    ...base, ...real("DEBIT"), label: "Investment property", element: "ASSET", defaultTerm: "NON_CURRENT", codeBlocks: ["12"],
    statementLines: div2("BS › Non-current assets › Investment property"), cashFlow: "INVESTING",
    postedBy: ["fixed_assets", "manual"], manualNeedsApproval: true, yearEnd: "CARRY_FORWARD",
  },
  deposit: {
    ...base, ...personal("DEBIT"), label: "Deposits", element: "ASSET", defaultTerm: "SPLIT_BY_MATURITY", codeBlocks: ["12", "11"],
    statementLines: div2("BS › Non-current assets › Other non-current financial assets"), cashFlow: "INVESTING",
    postedBy: ["purchase", "banking", "tax", "manual"], yearEnd: "CARRY_FORWARD",
  },
  loan_given: {
    ...base, ...personal("DEBIT"), label: "Loans given", element: "ASSET", defaultTerm: "SPLIT_BY_MATURITY", codeBlocks: ["12", "11"],
    statementLines: div2("BS › Current assets › Financial assets: loans"), cashFlow: "INVESTING",
    postedBy: ["banking", "loan", "manual"], manualNeedsApproval: true, yearEnd: "CARRY_FORWARD",
  },
  intercompany: {
    ...base, ...personal("DEBIT"), label: "Intercompany balances", element: "ASSET", defaultTerm: "SPLIT_BY_MATURITY", codeBlocks: ["12", "11"],
    statementLines: div2("BS › Current assets › Financial assets: others"), cashFlow: "FINANCING",
    postedBy: ["banking", "manual"], softRules: [], yearEnd: "CARRY_FORWARD",
  },
  deferred_tax_asset: {
    // §67.10 D1: added now (AS 22 / Ind AS 12 apply to every company). Base chart 124110.
    ...base, ...real("DEBIT"), label: "Deferred tax assets (net)", element: "ASSET", defaultTerm: "NON_CURRENT", codeBlocks: ["12"],
    statementLines: div2("BS › Non-current assets › Deferred tax assets (net)"), cashFlow: "OPERATING_NONCASH",
    postedBy: ["period_close"], manualPosting: "BLOCKED", yearEnd: "CARRY_FORWARD",
  },

  // ── Liabilities ──
  trade_payable: {
    ...base, ...personal("CREDIT"), label: "Trade payables", element: "LIABILITY", defaultTerm: "SPLIT_BY_MATURITY", codeBlocks: ["21"],
    controlRole: "AP", partyType: "vendor", statementLines: div2("BS › Current liabilities › Trade payables"),
    cashFlow: "OPERATING_WC", postedBy: ["purchase", "logistics", "manual"], manualPosting: "ADJUSTMENT_ONLY", yearEnd: "CARRY_FORWARD",
  },
  capital_creditor: {
    ...base, ...personal("CREDIT"), label: "Capital creditors", element: "LIABILITY", defaultTerm: "SPLIT_BY_MATURITY", codeBlocks: ["21", "22"],
    partyType: "vendor", statementLines: div2("BS › Current liabilities › Financial liabilities: other financial liabilities"),
    cashFlow: "INVESTING", postedBy: ["purchase", "fixed_assets", "manual"], manualPosting: "ADJUSTMENT_ONLY", yearEnd: "CARRY_FORWARD",
  },
  customer_advance: {
    ...base, ...personal("CREDIT"), label: "Advances from customers (contract liability)", element: "LIABILITY",
    defaultTerm: "SPLIT_BY_MATURITY", codeBlocks: ["21", "22"], partyType: "customer",
    statementLines: div2("BS › Current liabilities › Other current liabilities"), cashFlow: "OPERATING_WC",
    postedBy: ["sales", "revenue_recognition", "projects", "manual"], manualPosting: "ADJUSTMENT_ONLY", yearEnd: "CARRY_FORWARD",
  },
  tax_output: {
    ...base, ...personal("CREDIT"), label: "Statutory dues (GST output, TDS, TCS payable)", element: "LIABILITY",
    defaultTerm: "CURRENT", codeBlocks: ["21"], controlRole: "TAX",
    statementLines: div2("BS › Current liabilities › Other current liabilities"), cashFlow: "OPERATING_WC",
    postedBy: ["sales", "purchase", "payroll", "tax", "manual"], manualPosting: "ADJUSTMENT_ONLY", yearEnd: "CARRY_FORWARD",
  },
  current_tax: {
    ...base, ...personal("CREDIT"), label: "Current tax liabilities (net)", element: "LIABILITY",
    defaultTerm: "CURRENT", codeBlocks: ["21"], controlRole: "TAX",
    statementLines: div2("BS › Current liabilities › Current tax liabilities (net)"), cashFlow: "OPERATING",
    postedBy: ["period_close", "tax"], manualPosting: "BLOCKED", yearEnd: "CARRY_FORWARD",
  },
  employee_payable: {
    ...base, ...personal("CREDIT"), label: "Employee dues payable", element: "LIABILITY", defaultTerm: "CURRENT",
    codeBlocks: ["21"], partyType: "employee", statementLines: div2("BS › Current liabilities › Other current liabilities"),
    cashFlow: "OPERATING_WC", postedBy: ["payroll", "expenses"], manualPosting: "BLOCKED", yearEnd: "CARRY_FORWARD",
  },
  accrued_expense: {
    ...base, ...personal("CREDIT"), label: "Accrued expenses", element: "LIABILITY", defaultTerm: "CURRENT", codeBlocks: ["21"],
    statementLines: div2("BS › Current liabilities › Other current liabilities"), cashFlow: "OPERATING_WC",
    postedBy: ["period_close", "purchase"], manualPosting: "BLOCKED", yearEnd: "CARRY_FORWARD",
  },
  deposit_received: {
    ...base, ...personal("CREDIT"), label: "Security deposits received", element: "LIABILITY", defaultTerm: "SPLIT_BY_MATURITY",
    codeBlocks: ["22", "21"], statementLines: div2("BS › Non-current liabilities › Financial liabilities: other financial liabilities"),
    cashFlow: "FINANCING", postedBy: ["sales", "banking", "manual"], yearEnd: "CARRY_FORWARD",
  },
  provision: {
    ...base, ...personal("CREDIT"), label: "Provisions", element: "LIABILITY", defaultTerm: "SPLIT_BY_MATURITY",
    codeBlocks: ["21", "22"], statementLines: div2("BS › Provisions (short-term or long-term by term)"),
    cashFlow: "OPERATING_NONCASH", postedBy: ["period_close", "payroll", "tax", "projects"], manualPosting: "BLOCKED", yearEnd: "CARRY_FORWARD",
  },
  borrowing: {
    ...base, ...personal("CREDIT"), label: "Borrowings", element: "LIABILITY", defaultTerm: "SPLIT_BY_MATURITY",
    codeBlocks: ["22", "21"], statementLines: div2("BS › Borrowings (current and non-current by repayment schedule)"),
    cashFlow: "FINANCING", postedBy: ["banking", "loan"], manualPosting: "BLOCKED", yearEnd: "CARRY_FORWARD",
  },
  lease_liability: {
    ...base, ...personal("CREDIT"), label: "Lease liabilities (Ind AS only)", element: "LIABILITY",
    defaultTerm: "SPLIT_BY_MATURITY", codeBlocks: ["22", "21"], statementLines: div2("BS › Lease liabilities"),
    cashFlow: "FINANCING", postedBy: ["lease"], manualPosting: "BLOCKED", yearEnd: "CARRY_FORWARD",
  },
  deferred_tax_liability: {
    // §67.10 D1. Base chart 221110.
    ...base, ...personal("CREDIT"), label: "Deferred tax liabilities (net)", element: "LIABILITY", defaultTerm: "NON_CURRENT",
    codeBlocks: ["22"], statementLines: div2("BS › Non-current liabilities › Deferred tax liabilities (net)"),
    cashFlow: "OPERATING_NONCASH", postedBy: ["period_close"], manualPosting: "BLOCKED", yearEnd: "CARRY_FORWARD",
  },

  // ── Equity ──
  share_capital: {
    ...base, ...personal("CREDIT"), label: "Share capital (owner's capital for a proprietor)", element: "EQUITY",
    defaultTerm: "NA", codeBlocks: ["31"], statementLines: div2("BS › Equity › Equity share capital (or Capital account)"),
    cashFlow: "FINANCING", postedBy: ["manual"], manualNeedsApproval: true, yearEnd: "CARRY_FORWARD",
  },
  reserves: {
    ...base, ...personal("CREDIT"), label: "Reserves", element: "EQUITY", defaultTerm: "NA", codeBlocks: ["31"],
    statementLines: div2("BS › Equity › Other equity"), cashFlow: "FINANCING", postedBy: ["manual"],
    manualNeedsApproval: true, yearEnd: "CARRY_FORWARD",
  },
  retained_earnings: {
    ...base, ...personal("CREDIT"), label: "Retained earnings", element: "EQUITY", defaultTerm: "NA", codeBlocks: ["31"],
    statementLines: div2("BS › Equity › Other equity › Retained earnings"), cashFlow: "NONE",
    // §66.1: no manual lines; receives profit or loss from the year-end close only (H-11).
    postedBy: ["year_end_close"], manualPosting: "BLOCKED", softRules: [], yearEnd: "CARRY_FORWARD",
  },
  drawings: {
    ...base, ...personal("DEBIT"), label: "Drawings", element: "EQUITY", contraOf: "share_capital", defaultTerm: "NA",
    codeBlocks: ["31"], statementLines: div2("BS › Equity › Capital account (deducted)"), cashFlow: "FINANCING",
    postedBy: ["banking", "expenses", "manual"], yearEnd: "CLOSE_TO_CAPITAL",
  },
  dividend: {
    // §67.10 D1: contra equity, an appropriation of profit; base chart 319920 Interim dividend.
    // shortcut: "board resolution reference required" is not enforced yet (manual approval only); the guard adds it with dividends.
    ...base, ...personal("DEBIT"), label: "Dividend", element: "EQUITY", contraOf: "retained_earnings", defaultTerm: "NA",
    codeBlocks: ["31"], statementLines: div2("BS › Equity › Other equity (appropriation in the statement of changes in equity)"),
    cashFlow: "FINANCING", postedBy: ["manual"], manualNeedsApproval: true, yearEnd: "CLOSE_TO_RETAINED_EARNINGS",
  },

  // ── Income ──
  revenue: {
    ...base, ...nominal("CREDIT"), label: "Revenue from operations", element: "INCOME", defaultTerm: "NA", plLayer: "REVENUE", codeBlocks: ["41"],
    statementLines: div2("P&L › Revenue from operations"), cashFlow: "OPERATING",
    postedBy: ["sales", "revenue_recognition", "projects", "manual"], yearEnd: "CLOSE_TO_RETAINED_EARNINGS",
  },
  other_income: {
    ...base, ...nominal("CREDIT"), label: "Other income", element: "INCOME", defaultTerm: "NA", plLayer: "OTHER_INCOME", codeBlocks: ["42"],
    // Interest and dividends are shown under Investing in the cash flow; the rest under Operating.
    statementLines: div2("P&L › Other income"), cashFlow: "OPERATING",
    postedBy: ["purchase", "sales", "banking", "fixed_assets", "manual"], yearEnd: "CLOSE_TO_RETAINED_EARNINGS", // purchase/sales: realised exchange gains
  },

  // ── Expenses (§67.2 splits §66.1's expense class into the Schedule III lines) ──
  material_cost: {
    ...base, ...nominal("DEBIT"), label: "Cost of materials / purchases of stock-in-trade", element: "EXPENSE",
    defaultTerm: "NA", plLayer: "COGS", codeBlocks: ["51"],
    statementLines: div2("P&L › Cost of materials consumed / Purchases of stock-in-trade (by subtype)"), cashFlow: "OPERATING",
    postedBy: ["purchase", "inventory", "manufacturing", "logistics", "projects", "manual"], yearEnd: "CLOSE_TO_RETAINED_EARNINGS",
  },
  inventory_change: {
    // §67.2b: "Dr or Cr". DEBIT is the expense element's normal side; soft rule S-01 is off because either side is normal.
    ...base, ...nominal("DEBIT"), label: "Changes in inventories", element: "EXPENSE", defaultTerm: "NA", plLayer: "COGS", codeBlocks: ["51"],
    statementLines: div2("P&L › Changes in inventories"), cashFlow: "OPERATING_NONCASH",
    postedBy: ["inventory", "manufacturing"], manualPosting: "BLOCKED", softRules: [], yearEnd: "CLOSE_TO_RETAINED_EARNINGS",
  },
  employee_cost: {
    ...base, ...nominal("DEBIT"), label: "Employee benefits expense", element: "EXPENSE", defaultTerm: "NA", plLayer: "OPEX", codeBlocks: ["71"],
    statementLines: div2("P&L › Employee benefits expense"), cashFlow: "OPERATING",
    postedBy: ["payroll", "manufacturing", "projects", "manual"], yearEnd: "CLOSE_TO_RETAINED_EARNINGS",
  },
  finance_cost: {
    ...base, ...nominal("DEBIT"), label: "Finance costs", element: "EXPENSE", defaultTerm: "NA", plLayer: "FINANCE", codeBlocks: ["82"],
    statementLines: div2("P&L › Finance costs"), cashFlow: "FINANCING",
    postedBy: ["banking", "loan", "lease", "manual"], yearEnd: "CLOSE_TO_RETAINED_EARNINGS",
  },
  depreciation_expense: {
    ...base, ...nominal("DEBIT"), label: "Depreciation and amortisation expense", element: "EXPENSE", defaultTerm: "NA",
    plLayer: "D_AND_A", codeBlocks: ["81"], statementLines: div2("P&L › Depreciation and amortisation expense"), cashFlow: "OPERATING_NONCASH",
    postedBy: ["depreciation"], manualPosting: "BLOCKED", yearEnd: "CLOSE_TO_RETAINED_EARNINGS",
  },
  other_expense: {
    ...base, ...nominal("DEBIT"), label: "Other expenses", element: "EXPENSE", defaultTerm: "NA", plLayer: "OPEX", codeBlocks: ["61"],
    statementLines: div2("P&L › Other expenses (by subtype in the note)"), cashFlow: "OPERATING",
    postedBy: ["purchase", "sales", "expenses", "payroll", "banking", "manufacturing", "logistics", "projects", "period_close", "manual"], yearEnd: "CLOSE_TO_RETAINED_EARNINGS",
  },
  tax_expense: {
    ...base, ...nominal("DEBIT"), label: "Tax expense (current, deferred)", element: "EXPENSE", defaultTerm: "NA",
    plLayer: "TAX", codeBlocks: ["91"], statementLines: div2("P&L › Tax expense"), cashFlow: "OPERATING",
    postedBy: ["period_close"], manualPosting: "BLOCKED", yearEnd: "CLOSE_TO_RETAINED_EARNINGS",
  },
  exceptional_item: {
    // §67.2b: "Dr or Cr", manual with approval. Element EXPENSE / DEBIT by default; S-01 off as either side is normal.
    ...base, ...nominal("DEBIT"), label: "Exceptional items", element: "EXPENSE", defaultTerm: "NA", plLayer: "EXCEPTIONAL", codeBlocks: ["61"],
    statementLines: div2("P&L › Exceptional items"), cashFlow: "OPERATING", postedBy: ["manual"],
    manualNeedsApproval: true, softRules: [], yearEnd: "CLOSE_TO_RETAINED_EARNINGS",
  },
  oci_item: {
    // §67.10 D1, Ind AS only: "Dr or Cr", so EXPENSE / DEBIT like the other either-side classes, S-01 off. Block 92.
    ...base, ...nominal("DEBIT"), label: "Other comprehensive income items (Ind AS only)", element: "EXPENSE", defaultTerm: "NA",
    plLayer: "OCI", codeBlocks: ["92"], statementLines: div2("P&L › Other comprehensive income (items that will not / will be reclassified)"),
    cashFlow: "NONE", postedBy: ["period_close", "payroll"], manualPosting: "BLOCKED", softRules: [], yearEnd: "CLOSE_TO_OCI_RESERVE",
  },

  // ── System ──
  suspense: {
    ...base, nature: "SYSTEM", normalBalance: "CREDIT", label: "Suspense", element: "LIABILITY", defaultTerm: "CURRENT",
    codeBlocks: ["99"], controlRole: "SUSPENSE", statementLines: div2("Never shown; any balance blocks period close"),
    cashFlow: "NONE", postedBy: ["posting_guard"], manualPosting: "BLOCKED", softRules: [], yearEnd: "MUST_BE_ZERO",
  },
  opening_difference: {
    ...base, nature: "SYSTEM", normalBalance: "CREDIT", label: "Opening balance difference", element: "EQUITY",
    defaultTerm: "NA", codeBlocks: ["99"], controlRole: "SUSPENSE",
    statementLines: div2("BS › Equity › Other equity (until cleared; blocks closing of the first period)"), cashFlow: "NONE",
    postedBy: ["opening_balance"], manualPosting: "BLOCKED", softRules: [], yearEnd: "MUST_BE_ZERO",
  },

  // ── Header ──
  group: {
    ...base, nature: null, normalBalance: "PARENT", label: "Group (header)", element: null, defaultTerm: "NA", codeBlocks: [],
    statementLines: div2("Rolls up its children"), cashFlow: "NONE", postedBy: [], manualPosting: "BLOCKED", softRules: [],
    yearEnd: "NA", isPosting: false,
  },
};

export const ACCOUNT_CLASSES: Readonly<Record<AccountClassId, AccountClassDef>> = Object.freeze(
  Object.fromEntries(
    Object.entries(DEFS).map(([id, def]) => [id, Object.freeze({ id, ...def, postedBy: [...def.postedBy] })]),
  ) as Record<AccountClassId, AccountClassDef>,
);

export const ACCOUNT_CLASS_IDS = Object.keys(ACCOUNT_CLASSES) as AccountClassId[];

export function isAccountClassId(value: unknown): value is AccountClassId {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(ACCOUNT_CLASSES, value);
}

export function getAccountClass(id: AccountClassId): AccountClassDef;
export function getAccountClass(id: string): AccountClassDef | undefined;
export function getAccountClass(id: string): AccountClassDef | undefined {
  return isAccountClassId(id) ? ACCOUNT_CLASSES[id] : undefined;
}

// ───────────────────────── §62 Schedule III template leaves ─────────────────────────

/** §62.1 statement templates (pack data in `packs/in/templates/`). */
export type TemplateLayoutId = "IN-S3-DIV2" | "IN-S3-DIV1";
export const TEMPLATE_LAYOUT_IDS: readonly TemplateLayoutId[] = ["IN-S3-DIV2", "IN-S3-DIV1"];

/**
 * Default mapping (mapping version 0): the leaf line each class fills in each layout, in the BS
 * template for asset/liability/equity classes and the P&L template for income/expense classes
 * (whose closing balances also land on the BS "other equity" / "reserves and surplus" leaf until
 * year-end close). Split-by-maturity classes take one side until maturity schedules exist (§62.5.3
 * step 3); a mapping version moves an account to the other side. Division I lines are Verify (CA).
 */
export const TEMPLATE_LEAVES: Readonly<Record<Exclude<AccountClassId, "group">, Record<TemplateLayoutId, string>>> = {
  cash: { "IN-S3-DIV2": "BS.A2.b3", "IN-S3-DIV1": "BS1.A2.d" },
  bank: { "IN-S3-DIV2": "BS.A2.b3", "IN-S3-DIV1": "BS1.A2.d" },
  trade_receivable: { "IN-S3-DIV2": "BS.A2.b2", "IN-S3-DIV1": "BS1.A2.c" },
  ecl_allowance: { "IN-S3-DIV2": "BS.A2.b2", "IN-S3-DIV1": "BS1.A2.c" },
  advance_to_supplier: { "IN-S3-DIV2": "BS.A2.d", "IN-S3-DIV1": "BS1.A2.e" },
  prepaid: { "IN-S3-DIV2": "BS.A2.d", "IN-S3-DIV1": "BS1.A2.f" },
  accrued_income: { "IN-S3-DIV2": "BS.A2.d", "IN-S3-DIV1": "BS1.A2.f" },
  other_receivable: { "IN-S3-DIV2": "BS.A2.b6", "IN-S3-DIV1": "BS1.A2.e" },
  tax_input: { "IN-S3-DIV2": "BS.A2.d", "IN-S3-DIV1": "BS1.A2.f" },
  inventory: { "IN-S3-DIV2": "BS.A2.a", "IN-S3-DIV1": "BS1.A2.b" },
  investment: { "IN-S3-DIV2": "BS.A1.h1", "IN-S3-DIV1": "BS1.A1.b" },
  ppe: { "IN-S3-DIV2": "BS.A1.a", "IN-S3-DIV1": "BS1.A1.a1" },
  accumulated_depreciation: { "IN-S3-DIV2": "BS.A1.a", "IN-S3-DIV1": "BS1.A1.a1" },
  cwip: { "IN-S3-DIV2": "BS.A1.b", "IN-S3-DIV1": "BS1.A1.a3" },
  intangible: { "IN-S3-DIV2": "BS.A1.e", "IN-S3-DIV1": "BS1.A1.a2" },
  intangible_under_development: { "IN-S3-DIV2": "BS.A1.f", "IN-S3-DIV1": "BS1.A1.a4" },
  right_of_use_asset: { "IN-S3-DIV2": "BS.A1.b2", "IN-S3-DIV1": "BS1.A1.a1" },
  investment_property: { "IN-S3-DIV2": "BS.A1.c", "IN-S3-DIV1": "BS1.A1.b" },
  deposit: { "IN-S3-DIV2": "BS.A1.h4", "IN-S3-DIV1": "BS1.A1.d" },
  loan_given: { "IN-S3-DIV2": "BS.A2.b5", "IN-S3-DIV1": "BS1.A2.e" },
  intercompany: { "IN-S3-DIV2": "BS.A2.b6", "IN-S3-DIV1": "BS1.A2.e" },
  deferred_tax_asset: { "IN-S3-DIV2": "BS.A1.i", "IN-S3-DIV1": "BS1.A1.c" },
  trade_payable: { "IN-S3-DIV2": "BS.L2.c2", "IN-S3-DIV1": "BS1.L2.b2" },
  capital_creditor: { "IN-S3-DIV2": "BS.L2.d", "IN-S3-DIV1": "BS1.L2.c" },
  customer_advance: { "IN-S3-DIV2": "BS.L2.e", "IN-S3-DIV1": "BS1.L2.c" },
  tax_output: { "IN-S3-DIV2": "BS.L2.e", "IN-S3-DIV1": "BS1.L2.c" },
  current_tax: { "IN-S3-DIV2": "BS.L2.g", "IN-S3-DIV1": "BS1.L2.c" },
  employee_payable: { "IN-S3-DIV2": "BS.L2.e", "IN-S3-DIV1": "BS1.L2.c" },
  accrued_expense: { "IN-S3-DIV2": "BS.L2.e", "IN-S3-DIV1": "BS1.L2.c" },
  deposit_received: { "IN-S3-DIV2": "BS.L1.d", "IN-S3-DIV1": "BS1.L1.c" },
  provision: { "IN-S3-DIV2": "BS.L2.f", "IN-S3-DIV1": "BS1.L2.d" },
  borrowing: { "IN-S3-DIV2": "BS.L1.a", "IN-S3-DIV1": "BS1.L1.a" },
  lease_liability: { "IN-S3-DIV2": "BS.L1.b", "IN-S3-DIV1": "BS1.L1.c" },
  deferred_tax_liability: { "IN-S3-DIV2": "BS.L1.f", "IN-S3-DIV1": "BS1.L1.b" },
  share_capital: { "IN-S3-DIV2": "BS.E1.a", "IN-S3-DIV1": "BS1.E1.a" },
  drawings: { "IN-S3-DIV2": "BS.E1.a", "IN-S3-DIV1": "BS1.E1.a" },
  reserves: { "IN-S3-DIV2": "BS.E1.b", "IN-S3-DIV1": "BS1.E1.b" },
  retained_earnings: { "IN-S3-DIV2": "BS.E1.b", "IN-S3-DIV1": "BS1.E1.b" },
  dividend: { "IN-S3-DIV2": "BS.E1.b", "IN-S3-DIV1": "BS1.E1.b" },
  opening_difference: { "IN-S3-DIV2": "BS.E1.b", "IN-S3-DIV1": "BS1.E1.b" },
  suspense: { "IN-S3-DIV2": "BS.L2.S", "IN-S3-DIV1": "BS1.L2.S" },
  revenue: { "IN-S3-DIV2": "PL.I", "IN-S3-DIV1": "PL1.I" },
  other_income: { "IN-S3-DIV2": "PL.II", "IN-S3-DIV1": "PL1.II" },
  material_cost: { "IN-S3-DIV2": "PL.IV.a", "IN-S3-DIV1": "PL1.IV.a" },
  inventory_change: { "IN-S3-DIV2": "PL.IV.c", "IN-S3-DIV1": "PL1.IV.c" },
  employee_cost: { "IN-S3-DIV2": "PL.IV.d", "IN-S3-DIV1": "PL1.IV.d" },
  finance_cost: { "IN-S3-DIV2": "PL.IV.e", "IN-S3-DIV1": "PL1.IV.e" },
  depreciation_expense: { "IN-S3-DIV2": "PL.IV.f", "IN-S3-DIV1": "PL1.IV.f" },
  other_expense: { "IN-S3-DIV2": "PL.IV.g", "IN-S3-DIV1": "PL1.IV.g" },
  tax_expense: { "IN-S3-DIV2": "PL.VIII.a", "IN-S3-DIV1": "PL1.X" },
  exceptional_item: { "IN-S3-DIV2": "PL.VI", "IN-S3-DIV1": "PL1.VI" },
  oci_item: { "IN-S3-DIV2": "PL.XIV.A.i", "IN-S3-DIV1": "PL1.M" },
};

/** §62.1.5 / §67.11.6: Ind AS-only classes map to their nearest Division I line and are flagged there (AC-STM-02). */
export const IND_AS_ONLY_CLASSES: readonly AccountClassId[] = ["lease_liability", "right_of_use_asset", "oci_item"];

/** §67.11.5: subtype-level management P&L layer overrides (e.g. Direct Labour / Cloud Hosting -> COGS). */
export const SUBTYPE_PL_LAYER_OVERRIDES: Readonly<Record<string, PlLayer>> = {
  DIRECT_COST: "COGS",
  DIRECT_LABOUR: "COGS",
  FACTORY_OVERHEAD: "COGS",
  SUBCONTRACTING: "COGS",
  HOSTING_COST: "COGS",
  OTHER_OPERATING_REVENUE: "REVENUE",
};

export function resolvePlLayer(classId: AccountClassId, subtype?: string | null): PlLayer | undefined {
  if (subtype && SUBTYPE_PL_LAYER_OVERRIDES[subtype]) return SUBTYPE_PL_LAYER_OVERRIDES[subtype];
  return ACCOUNT_CLASSES[classId]?.plLayer;
}
