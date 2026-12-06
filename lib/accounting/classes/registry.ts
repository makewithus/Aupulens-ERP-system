/**
 * Account class registry (PRD §66.1 / §67.2, ticket ACC-01).
 *
 * The class is the one choice a person makes when creating an account. Everything else
 * (element, nature, normal balance, who may post, party rules, year-end behaviour) comes
 * from here, so an "expense" account behaves like an expense everywhere in the ERP.
 * Pure data: no DB, safe to import from client and server.
 */

export type Element = "ASSET" | "LIABILITY" | "EQUITY" | "INCOME" | "EXPENSE";
export type Nature = "REAL" | "PERSONAL" | "NOMINAL" | "SYSTEM";
export type NormalBalance = "DEBIT" | "CREDIT" | "EITHER";

/** Which service wrote the journal. AI tools post with the origin of the work they do (usually "manual"). */
export type JournalOrigin =
  | "manual"
  | "sales" // invoices, credit notes, customer receipts
  | "purchase" // bills, debit notes, vendor payments
  | "banking" // bank feeds, contra, transfers, bank charges and interest
  | "payroll"
  | "inventory" // inventory valuation: receipts, deliveries, manufacturing
  | "fixed_asset" // capitalisation, depreciation runs, disposals
  | "tax" // tax engine settlements
  | "close" // period-close agent and year-end close
  | "opening" // opening balances (§67.5)
  | "system"; // posting guard itself (suspense)

/** ALLOWED: any manual line. ADJUSTMENT_ONLY: manual lines need isAdjustment + reason (+ party when required). BLOCKED: never manual. */
export type ManualPosting = "ALLOWED" | "ADJUSTMENT_ONLY" | "BLOCKED";
export type PartyType = "customer" | "vendor" | "employee" | "asset";
export type YearEnd = "CARRY_FORWARD" | "CLOSE_TO_RETAINED_EARNINGS" | "CLOSE_TO_CAPITAL" | "CLOSE_TO_OCI_RESERVE" | "MUST_BE_ZERO";
export type CashFlow = "CASH" | "OPERATING_WC" | "OPERATING_NONCASH" | "OPERATING" | "INVESTING" | "FINANCING" | "NONE";

export type SoftRuleId = "S-01" | "S-02" | "S-03" | "S-04" | "S-05" | "S-06" | "S-07";

export const ACCOUNT_CLASS_IDS = [
  "cash", "bank", "trade_receivable", "ecl_allowance", "advance_to_supplier", "prepaid", "accrued_income",
  "other_receivable", "tax_input", "inventory", "investment", "ppe", "accumulated_depreciation", "cwip",
  "intangible", "deposit", "deferred_tax_asset", "trade_payable", "customer_advance", "tax_output", "employee_payable",
  "accrued_expense", "provision", "borrowing", "lease_liability", "deferred_tax_liability", "share_capital", "reserves",
  "retained_earnings", "drawings", "dividend", "revenue", "other_income", "material_cost", "inventory_change",
  "employee_cost", "finance_cost", "depreciation_expense", "other_expense", "tax_expense",
  "exceptional_item", "oci_item", "suspense", "opening_difference",
] as const;

export type AccountClassId = (typeof ACCOUNT_CLASS_IDS)[number];

export interface AccountClassDef {
  id: AccountClassId;
  label: string;
  element: Element;
  nature: Nature;
  normalBalance: NormalBalance;
  contraOf?: AccountClassId;
  /** Code block (first two digits of the 6-digit code, §67.3) new accounts of this class default to. */
  codeBlocks: string[];
  /** Origins other than manual that may post. Manual is governed by `manualPosting`. */
  postedBy: JournalOrigin[];
  manualPosting: ManualPosting;
  partyRequired: PartyType | null;
  /** Manual lines must carry this reference (e.g. the board resolution for a dividend), checked under H-05. */
  manualReference?: string;
  /** H-09 (cash never negative) vs S-07 (bank below overdraft limit). */
  balanceFloor: "ZERO" | "OVERDRAFT_LIMIT" | null;
  cashFlow: CashFlow;
  yearEnd: YearEnd;
}

const BS: JournalOrigin[] = ["opening"]; // every balance-sheet class takes opening balances

const def = (id: AccountClassId, d: Omit<AccountClassDef, "id">): AccountClassDef => ({ id, ...d });

const CLASS_LIST: AccountClassDef[] = [
  // ── Assets ──
  def("cash", { label: "Cash", element: "ASSET", nature: "REAL", normalBalance: "DEBIT", codeBlocks: ["11"], postedBy: [...BS, "sales", "purchase", "banking", "payroll"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: "ZERO", cashFlow: "CASH", yearEnd: "CARRY_FORWARD" }),
  def("bank", { label: "Bank", element: "ASSET", nature: "REAL", normalBalance: "DEBIT", codeBlocks: ["11"], postedBy: [...BS, "sales", "purchase", "banking", "payroll"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: "OVERDRAFT_LIMIT", cashFlow: "CASH", yearEnd: "CARRY_FORWARD" }),
  def("trade_receivable", { label: "Trade receivables", element: "ASSET", nature: "PERSONAL", normalBalance: "DEBIT", codeBlocks: ["11"], postedBy: [...BS, "sales"], manualPosting: "ADJUSTMENT_ONLY", partyRequired: "customer", balanceFloor: null, cashFlow: "OPERATING_WC", yearEnd: "CARRY_FORWARD" }),
  def("ecl_allowance", { label: "Allowance for expected credit loss", element: "ASSET", nature: "REAL", normalBalance: "CREDIT", contraOf: "trade_receivable", codeBlocks: ["11"], postedBy: [...BS, "close"], manualPosting: "BLOCKED", partyRequired: null, balanceFloor: null, cashFlow: "OPERATING_NONCASH", yearEnd: "CARRY_FORWARD" }),
  def("advance_to_supplier", { label: "Advances to suppliers", element: "ASSET", nature: "PERSONAL", normalBalance: "DEBIT", codeBlocks: ["11"], postedBy: [...BS, "purchase"], manualPosting: "ADJUSTMENT_ONLY", partyRequired: "vendor", balanceFloor: null, cashFlow: "OPERATING_WC", yearEnd: "CARRY_FORWARD" }),
  def("prepaid", { label: "Prepaid expenses", element: "ASSET", nature: "PERSONAL", normalBalance: "DEBIT", codeBlocks: ["11"], postedBy: [...BS, "purchase", "close"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: null, cashFlow: "OPERATING_WC", yearEnd: "CARRY_FORWARD" }),
  def("accrued_income", { label: "Accrued income (contract assets)", element: "ASSET", nature: "PERSONAL", normalBalance: "DEBIT", codeBlocks: ["11"], postedBy: [...BS, "sales", "close"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: null, cashFlow: "OPERATING_WC", yearEnd: "CARRY_FORWARD" }),
  def("other_receivable", { label: "Other receivables", element: "ASSET", nature: "PERSONAL", normalBalance: "DEBIT", codeBlocks: ["11"], postedBy: [...BS, "payroll", "banking"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: null, cashFlow: "OPERATING_WC", yearEnd: "CARRY_FORWARD" }),
  def("tax_input", { label: "Tax input (GST input, TDS receivable)", element: "ASSET", nature: "PERSONAL", normalBalance: "DEBIT", codeBlocks: ["11"], postedBy: [...BS, "purchase", "sales", "tax"], manualPosting: "ADJUSTMENT_ONLY", partyRequired: null, balanceFloor: null, cashFlow: "OPERATING_WC", yearEnd: "CARRY_FORWARD" }),
  def("inventory", { label: "Inventories", element: "ASSET", nature: "REAL", normalBalance: "DEBIT", codeBlocks: ["11"], postedBy: [...BS, "inventory"], manualPosting: "ADJUSTMENT_ONLY", partyRequired: null, balanceFloor: null, cashFlow: "OPERATING_WC", yearEnd: "CARRY_FORWARD" }),
  def("investment", { label: "Investments", element: "ASSET", nature: "REAL", normalBalance: "DEBIT", codeBlocks: ["11", "12"], postedBy: [...BS, "banking"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: null, cashFlow: "INVESTING", yearEnd: "CARRY_FORWARD" }),
  def("ppe", { label: "Property, plant and equipment", element: "ASSET", nature: "REAL", normalBalance: "DEBIT", codeBlocks: ["12"], postedBy: [...BS, "fixed_asset", "purchase"], manualPosting: "ADJUSTMENT_ONLY", partyRequired: null, balanceFloor: null, cashFlow: "INVESTING", yearEnd: "CARRY_FORWARD" }),
  def("accumulated_depreciation", { label: "Accumulated depreciation", element: "ASSET", nature: "REAL", normalBalance: "CREDIT", contraOf: "ppe", codeBlocks: ["12"], postedBy: [...BS, "fixed_asset"], manualPosting: "BLOCKED", partyRequired: null, balanceFloor: null, cashFlow: "OPERATING_NONCASH", yearEnd: "CARRY_FORWARD" }),
  def("cwip", { label: "Capital work-in-progress", element: "ASSET", nature: "REAL", normalBalance: "DEBIT", codeBlocks: ["12"], postedBy: [...BS, "purchase", "fixed_asset", "inventory"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: null, cashFlow: "INVESTING", yearEnd: "CARRY_FORWARD" }),
  def("intangible", { label: "Intangible assets", element: "ASSET", nature: "REAL", normalBalance: "DEBIT", codeBlocks: ["12"], postedBy: [...BS, "fixed_asset", "purchase"], manualPosting: "ADJUSTMENT_ONLY", partyRequired: null, balanceFloor: null, cashFlow: "INVESTING", yearEnd: "CARRY_FORWARD" }),
  def("deposit", { label: "Deposits", element: "ASSET", nature: "PERSONAL", normalBalance: "DEBIT", codeBlocks: ["12"], postedBy: [...BS, "purchase", "banking"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: null, cashFlow: "INVESTING", yearEnd: "CARRY_FORWARD" }),
  def("deferred_tax_asset", { label: "Deferred tax assets", element: "ASSET", nature: "REAL", normalBalance: "DEBIT", codeBlocks: ["12"], postedBy: [...BS, "close"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: null, cashFlow: "OPERATING_NONCASH", yearEnd: "CARRY_FORWARD" }),
  // ── Liabilities ──
  def("trade_payable", { label: "Trade payables", element: "LIABILITY", nature: "PERSONAL", normalBalance: "CREDIT", codeBlocks: ["21"], postedBy: [...BS, "purchase"], manualPosting: "ADJUSTMENT_ONLY", partyRequired: "vendor", balanceFloor: null, cashFlow: "OPERATING_WC", yearEnd: "CARRY_FORWARD" }),
  def("customer_advance", { label: "Advances from customers (contract liabilities)", element: "LIABILITY", nature: "PERSONAL", normalBalance: "CREDIT", codeBlocks: ["21"], postedBy: [...BS, "sales"], manualPosting: "ADJUSTMENT_ONLY", partyRequired: "customer", balanceFloor: null, cashFlow: "OPERATING_WC", yearEnd: "CARRY_FORWARD" }),
  def("tax_output", { label: "Tax output (GST output, TDS/TCS payable)", element: "LIABILITY", nature: "PERSONAL", normalBalance: "CREDIT", codeBlocks: ["21"], postedBy: [...BS, "sales", "purchase", "payroll", "tax"], manualPosting: "ADJUSTMENT_ONLY", partyRequired: null, balanceFloor: null, cashFlow: "OPERATING_WC", yearEnd: "CARRY_FORWARD" }),
  def("employee_payable", { label: "Employee payables", element: "LIABILITY", nature: "PERSONAL", normalBalance: "CREDIT", codeBlocks: ["21"], postedBy: [...BS, "payroll"], manualPosting: "ADJUSTMENT_ONLY", partyRequired: "employee", balanceFloor: null, cashFlow: "OPERATING_WC", yearEnd: "CARRY_FORWARD" }),
  def("accrued_expense", { label: "Accrued expenses", element: "LIABILITY", nature: "PERSONAL", normalBalance: "CREDIT", codeBlocks: ["21"], postedBy: [...BS, "purchase", "close"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: null, cashFlow: "OPERATING_WC", yearEnd: "CARRY_FORWARD" }),
  def("provision", { label: "Provisions", element: "LIABILITY", nature: "PERSONAL", normalBalance: "CREDIT", codeBlocks: ["21", "22"], postedBy: [...BS, "close", "payroll"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: null, cashFlow: "OPERATING_NONCASH", yearEnd: "CARRY_FORWARD" }),
  def("borrowing", { label: "Borrowings", element: "LIABILITY", nature: "PERSONAL", normalBalance: "CREDIT", codeBlocks: ["21", "22"], postedBy: [...BS, "banking"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: null, cashFlow: "FINANCING", yearEnd: "CARRY_FORWARD" }),
  def("lease_liability", { label: "Lease liabilities", element: "LIABILITY", nature: "PERSONAL", normalBalance: "CREDIT", codeBlocks: ["21", "22"], postedBy: [...BS, "close"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: null, cashFlow: "FINANCING", yearEnd: "CARRY_FORWARD" }),
  def("deferred_tax_liability", { label: "Deferred tax liabilities", element: "LIABILITY", nature: "PERSONAL", normalBalance: "CREDIT", codeBlocks: ["22"], postedBy: [...BS, "close"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: null, cashFlow: "OPERATING_NONCASH", yearEnd: "CARRY_FORWARD" }),
  // ── Equity ──
  def("share_capital", { label: "Share capital / owner's capital", element: "EQUITY", nature: "PERSONAL", normalBalance: "CREDIT", codeBlocks: ["31"], postedBy: [...BS, "close"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: null, cashFlow: "FINANCING", yearEnd: "CARRY_FORWARD" }),
  def("reserves", { label: "Reserves", element: "EQUITY", nature: "PERSONAL", normalBalance: "CREDIT", codeBlocks: ["31"], postedBy: [...BS], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: null, cashFlow: "FINANCING", yearEnd: "CARRY_FORWARD" }),
  def("retained_earnings", { label: "Retained earnings", element: "EQUITY", nature: "PERSONAL", normalBalance: "CREDIT", codeBlocks: ["31"], postedBy: [...BS, "close"], manualPosting: "BLOCKED", partyRequired: null, balanceFloor: null, cashFlow: "NONE", yearEnd: "CARRY_FORWARD" }),
  def("drawings", { label: "Drawings", element: "EQUITY", nature: "PERSONAL", normalBalance: "DEBIT", contraOf: "share_capital", codeBlocks: ["31"], postedBy: [...BS, "banking", "close"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: null, cashFlow: "FINANCING", yearEnd: "CLOSE_TO_CAPITAL" }),
  def("dividend", { label: "Dividends", element: "EQUITY", nature: "PERSONAL", normalBalance: "DEBIT", contraOf: "retained_earnings", codeBlocks: ["31"], postedBy: [...BS, "banking", "close"], manualPosting: "ALLOWED", manualReference: "board resolution reference", partyRequired: null, balanceFloor: null, cashFlow: "FINANCING", yearEnd: "CLOSE_TO_RETAINED_EARNINGS" }),
  // ── Income ──
  def("revenue", { label: "Revenue from operations", element: "INCOME", nature: "NOMINAL", normalBalance: "CREDIT", codeBlocks: ["41"], postedBy: ["sales", "close"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: null, cashFlow: "OPERATING", yearEnd: "CLOSE_TO_RETAINED_EARNINGS" }),
  def("other_income", { label: "Other income", element: "INCOME", nature: "NOMINAL", normalBalance: "CREDIT", codeBlocks: ["42"], postedBy: ["sales", "banking", "fixed_asset", "close"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: null, cashFlow: "OPERATING", yearEnd: "CLOSE_TO_RETAINED_EARNINGS" }),
  // ── Expenses ──
  def("material_cost", { label: "Cost of materials / purchases of stock-in-trade", element: "EXPENSE", nature: "NOMINAL", normalBalance: "DEBIT", codeBlocks: ["51"], postedBy: ["purchase", "inventory", "close"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: null, cashFlow: "OPERATING", yearEnd: "CLOSE_TO_RETAINED_EARNINGS" }),
  def("inventory_change", { label: "Changes in inventories", element: "EXPENSE", nature: "NOMINAL", normalBalance: "EITHER", codeBlocks: ["51"], postedBy: ["inventory", "close"], manualPosting: "BLOCKED", partyRequired: null, balanceFloor: null, cashFlow: "OPERATING_NONCASH", yearEnd: "CLOSE_TO_RETAINED_EARNINGS" }),
  def("employee_cost", { label: "Employee benefits expense", element: "EXPENSE", nature: "NOMINAL", normalBalance: "DEBIT", codeBlocks: ["71"], postedBy: ["payroll", "close"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: null, cashFlow: "OPERATING", yearEnd: "CLOSE_TO_RETAINED_EARNINGS" }),
  def("finance_cost", { label: "Finance costs", element: "EXPENSE", nature: "NOMINAL", normalBalance: "DEBIT", codeBlocks: ["82"], postedBy: ["banking", "purchase", "close"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: null, cashFlow: "FINANCING", yearEnd: "CLOSE_TO_RETAINED_EARNINGS" }),
  def("depreciation_expense", { label: "Depreciation and amortisation", element: "EXPENSE", nature: "NOMINAL", normalBalance: "DEBIT", codeBlocks: ["81"], postedBy: ["fixed_asset", "close"], manualPosting: "BLOCKED", partyRequired: null, balanceFloor: null, cashFlow: "OPERATING_NONCASH", yearEnd: "CLOSE_TO_RETAINED_EARNINGS" }),
  def("other_expense", { label: "Other expenses", element: "EXPENSE", nature: "NOMINAL", normalBalance: "DEBIT", codeBlocks: ["61"], postedBy: ["purchase", "banking", "close", "payroll"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: null, cashFlow: "OPERATING", yearEnd: "CLOSE_TO_RETAINED_EARNINGS" }),
  def("tax_expense", { label: "Tax expense", element: "EXPENSE", nature: "NOMINAL", normalBalance: "DEBIT", codeBlocks: ["91"], postedBy: ["close", "tax"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: null, cashFlow: "OPERATING", yearEnd: "CLOSE_TO_RETAINED_EARNINGS" }),
  def("exceptional_item", { label: "Exceptional items", element: "EXPENSE", nature: "NOMINAL", normalBalance: "EITHER", codeBlocks: ["61"], postedBy: ["close"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: null, cashFlow: "OPERATING", yearEnd: "CLOSE_TO_RETAINED_EARNINGS" }),
  // Ind AS only (§67.10 D1): other comprehensive income, shown below profit, closes to the OCI reserve.
  def("oci_item", { label: "Other comprehensive income", element: "INCOME", nature: "NOMINAL", normalBalance: "EITHER", codeBlocks: ["92"], postedBy: ["close", "payroll"], manualPosting: "ALLOWED", partyRequired: null, balanceFloor: null, cashFlow: "NONE", yearEnd: "CLOSE_TO_OCI_RESERVE" }),
  // ── System ──
  def("suspense", { label: "Suspense", element: "LIABILITY", nature: "SYSTEM", normalBalance: "CREDIT", codeBlocks: ["99"], postedBy: ["system"], manualPosting: "BLOCKED", partyRequired: null, balanceFloor: null, cashFlow: "NONE", yearEnd: "MUST_BE_ZERO" }),
  def("opening_difference", { label: "Opening balance difference", element: "EQUITY", nature: "SYSTEM", normalBalance: "CREDIT", codeBlocks: ["99"], postedBy: ["opening"], manualPosting: "BLOCKED", partyRequired: null, balanceFloor: null, cashFlow: "NONE", yearEnd: "MUST_BE_ZERO" }),
];

export const ACCOUNT_CLASSES: Readonly<Record<AccountClassId, AccountClassDef>> = Object.freeze(
  Object.fromEntries(CLASS_LIST.map((c) => [c.id, c])) as Record<AccountClassId, AccountClassDef>,
);

export function isAccountClassId(value: unknown): value is AccountClassId {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(ACCOUNT_CLASSES, value);
}

export function getAccountClass(id: AccountClassId): AccountClassDef {
  return ACCOUNT_CLASSES[id];
}

/**
 * Best-effort class for an account that predates `accountClass` (legacy `account_type`, or the
 * user-defined AccountType `segment`). Used by the posting guard until ACC-07 classifies every
 * account, and as the proposal source for the ACC-07 classify script. Returns null when unsure.
 */
export function inferLegacyAccountClass(a: {
  account_type?: string | null;
  segment?: string | null;
  name?: string | null;
}): AccountClassId | null {
  const name = (a.name ?? "").toLowerCase();
  const has = (re: RegExp) => re.test(name);
  const cashOrBank = (): AccountClassId => (has(/cash/) && !has(/bank/) ? "cash" : "bank");

  switch (a.account_type) {
    case "asset_receivable": return "trade_receivable";
    case "asset_cash": return cashOrBank();
    case "asset_prepayments": return "prepaid";
    case "asset_fixed": return has(/accum|depreciation/) ? "accumulated_depreciation" : "ppe";
    case "asset_current": return has(/gst|tds|tcs|tax/) ? "tax_input" : has(/inventory|stock/) ? "inventory" : "other_receivable";
    case "asset_non_current": return "deposit";
    case "liability_payable": return "trade_payable";
    case "liability_credit_card": return "borrowing";
    case "liability_current": return has(/gst|tds|tcs|tax/) ? "tax_output" : has(/salary|salaries|payroll|wage/) ? "employee_payable" : "accrued_expense";
    case "liability_non_current": return "borrowing";
    case "equity": return has(/drawing/) ? "drawings" : has(/reserve/) ? "reserves" : has(/retained|surplus/) ? "retained_earnings" : "share_capital";
    case "equity_unaffected": return "retained_earnings";
    case "income": return "revenue";
    case "income_other": return "other_income";
    case "expense_depreciation": return "depreciation_expense";
    case "expense_direct_cost": return "material_cost";
    case "expense": return expenseByName(has);
    case "off_balance": return null;
  }

  switch (a.segment) {
    case "Cash and cash equivalents": return cashOrBank();
    case "Equity": return has(/dividend/) ? "dividend" : has(/drawing/) ? "drawings" : has(/retained/) ? "retained_earnings" : "share_capital";
    case "Income": return "revenue";
    case "Other Income": return "other_income";
    case "Cost Of Goods Sold": return "material_cost";
    case "Expense":
    case "Other Expense": return expenseByName(has);
    case "Fixed Asset": return has(/intangible|goodwill|patent|trademark|software/) ? "intangible" : has(/accum|depreciation/) ? "accumulated_depreciation" : "ppe";
    case "Non Current Asset":
    case "Other Asset": return has(/deferred tax/) ? "deferred_tax_asset" : "deposit";
    case "Other Current Asset":
      if (has(/receivable/) && !has(/tds|tax/)) return "trade_receivable";
      if (has(/gst|tds|tcs|tax/)) return "tax_input";
      if (has(/inventory|stock|finished goods|work in progress|raw material/)) return "inventory";
      if (has(/prepaid/)) return "prepaid";
      return "other_receivable";
    case "Stock": return "inventory";
    case "Other Current Liability":
      if (has(/accounts payable|trade payable/)) return "trade_payable";
      if (has(/gst|tds|tcs|tax/)) return "tax_output";
      if (has(/unearned|advance/)) return "customer_advance";
      if (has(/credit card/)) return "borrowing";
      if (has(/salary|salaries|payroll|wage|employee/)) return "employee_payable";
      if (has(/opening balance/)) return "opening_difference";
      return "accrued_expense";
    case "Non Current Liability":
    case "Other Liability": return has(/deferred tax/) ? "deferred_tax_liability" : "borrowing";
  }
  return null;
}

function expenseByName(has: (re: RegExp) => boolean): AccountClassId {
  if (has(/depreciation|amorti[sz]ation/)) return "depreciation_expense";
  if (has(/salary|salaries|wage|payroll|staff cost|employee|bonus|gratuity|provident/)) return "employee_cost";
  if (has(/interest|finance cost|bank loan/)) return "finance_cost";
  if (has(/income tax|current tax|deferred tax/)) return "tax_expense";
  if (has(/raw material|purchase|cost of goods|merchandise/)) return "material_cost";
  return "other_expense";
}
