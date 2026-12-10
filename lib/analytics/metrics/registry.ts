/**
 * CH-02 (PRD §63.4.1): one definition per metric. Client-safe (no models): a chart asks for an id,
 * never a collection. Compute functions live in `service.ts` (server only).
 *
 * Rules: a ledger metric names the statement rows it is (`statementLine`, ACC-12 row ids) and is
 * built by the statement engine's own `buildRows`; only `source: "ledger"` metrics may use a ledger
 * word in their label (Revenue, Expense, Profit, Income, Cash): tested in tests/charts.
 * Since CH-12 every id is built; a future `status: "planned"` metric (with its `ticket`) makes the API answer 501.
 */
export const METRIC_IDS = [
  "fin.revenue", "fin.expense", "fin.net_income", "fin.cash_balance", "fin.cash_flow",
  "fin.ar_ageing", "fin.ap_ageing", "fin.current_ratio", "fin.quick_ratio", "fin.opex_by_account",
  "sales.bookings", "sales.invoiced", "sales.quote_conversion",
  "inv.stock_value", "inv.stock_qty", "inv.movement_qty",
  "mfg.wip_value", "mfg.output_qty",
  "hr.payroll_cost", "hr.headcount",
  "crm.pipeline_value", "crm.win_rate", "crm.renewal_rate",
  "proj.on_time_rate", "proj.budget_burn",
] as const;
export type MetricId = (typeof METRIC_IDS)[number];

export type MetricUnit = "INR" | "USD" | "count" | "qty" | "percent" | "ratio" | "days";
export type MetricScope = "finance" | "sales" | "inventory" | "manufacturing" | "hr" | "crm" | "project";

export interface MetricDefinition {
  id: MetricId;
  /** The one label used everywhere for this id. */
  label: string;
  unit: MetricUnit;
  source: "ledger" | "subledger" | "operational";
  basis: "period_sum" | "closing_balance" | "ratio" | "count";
  /** ACC-12 statement row ids the metric is computed from (required for ledger metrics). */
  statementLine?: string[];
  reconcilesTo?: { report: "pl" | "bs" | "cf" | "tb" | "ar_ageing" | "ap_ageing" | "stock_valuation"; line: string };
  /** Module whose read access the metric needs (RBAC per metric, AC-CH-03c). */
  scope: MetricScope;
  status: "built" | "planned";
  /** Ticket that builds a planned metric. */
  ticket?: string;
}

const ledger = (id: MetricId, label: string, basis: MetricDefinition["basis"], unit: MetricUnit, statementLine: string[], reconcilesTo?: MetricDefinition["reconcilesTo"]): MetricDefinition =>
  ({ id, label, unit, source: "ledger", basis, statementLine, reconcilesTo, scope: "finance", status: "built" });

export const METRICS: Record<MetricId, MetricDefinition> = {
  "fin.revenue": ledger("fin.revenue", "Revenue", "period_sum", "INR", ["pl.total_income"], { report: "pl", line: "pl.total_income" }),
  "fin.expense": ledger("fin.expense", "Expenses", "period_sum", "INR", ["pl.total_expenses"], { report: "pl", line: "pl.total_expenses" }),
  "fin.net_income": ledger("fin.net_income", "Net income", "period_sum", "INR", ["pl.profit_for_the_period"], { report: "pl", line: "pl.profit_for_the_period" }),
  "fin.cash_balance": ledger("fin.cash_balance", "Cash balance", "closing_balance", "INR", ["bs.line.cash_and_cash_equivalents"], { report: "bs", line: "bs.line.cash_and_cash_equivalents" }),
  "fin.cash_flow": ledger("fin.cash_flow", "Net cash flow", "period_sum", "INR", ["cf.net_change", "cf.net_operating", "cf.net_investing", "cf.net_financing", "cf.opening_cash", "cf.closing_cash"], { report: "cf", line: "cf.net_change" }),
  "fin.current_ratio": ledger("fin.current_ratio", "Current ratio", "ratio", "ratio", ["bs.group.current_assets.total", "bs.group.current_liabilities.total"]),
  "fin.quick_ratio": ledger("fin.quick_ratio", "Quick ratio", "ratio", "ratio", ["bs.group.current_assets.total", "bs.line.inventories", "bs.group.current_liabilities.total"]),
  "fin.opex_by_account": ledger("fin.opex_by_account", "Expenses by account", "period_sum", "INR", ["pl.total_expenses"], { report: "pl", line: "pl.total_expenses" }),
  // CH-07: open items (amountResidual) by due date as at today; the total ties to the control accounts' BS balance.
  "fin.ar_ageing": { id: "fin.ar_ageing", label: "Receivables ageing", unit: "INR", source: "subledger", basis: "closing_balance", reconcilesTo: { report: "bs", line: "ar_control" }, scope: "finance", status: "built" },
  "fin.ap_ageing": { id: "fin.ap_ageing", label: "Payables ageing", unit: "INR", source: "subledger", basis: "closing_balance", reconcilesTo: { report: "bs", line: "ap_control" }, scope: "finance", status: "built" },
  // CH-08 (operational.ts): Sales never uses the word Revenue. Invoiced = posted sales-invoice revenue lines, ex-GST.
  "sales.bookings": { id: "sales.bookings", label: "Bookings", unit: "INR", source: "operational", basis: "period_sum", scope: "sales", status: "built" },
  "sales.invoiced": { id: "sales.invoiced", label: "Invoiced", unit: "INR", source: "subledger", basis: "period_sum", reconcilesTo: { report: "pl", line: "pl.line.revenue_from_operations" }, scope: "sales", status: "built" },
  "sales.quote_conversion": { id: "sales.quote_conversion", label: "Quote conversion", unit: "percent", source: "operational", basis: "ratio", scope: "sales", status: "built" },
  // CH-09 (operational.ts): members are warehouses (value, quantity) or move types (movements).
  "inv.stock_value": { id: "inv.stock_value", label: "Stock value", unit: "INR", source: "subledger", basis: "closing_balance", reconcilesTo: { report: "bs", line: "bs.line.inventories" }, scope: "inventory", status: "built" },
  "inv.stock_qty": { id: "inv.stock_qty", label: "Stock quantity", unit: "qty", source: "operational", basis: "closing_balance", scope: "inventory", status: "built" },
  "inv.movement_qty": { id: "inv.movement_qty", label: "Movement quantity", unit: "qty", source: "operational", basis: "period_sum", scope: "inventory", status: "built" },
  // CH-10 (operational.ts): WIP is the Work-in-progress account balance; payroll ties to the P&L employee benefits line.
  "mfg.wip_value": { id: "mfg.wip_value", label: "WIP value", unit: "INR", source: "subledger", basis: "closing_balance", reconcilesTo: { report: "bs", line: "wip_account" }, scope: "manufacturing", status: "built" },
  "mfg.output_qty": { id: "mfg.output_qty", label: "Output quantity", unit: "qty", source: "operational", basis: "period_sum", scope: "manufacturing", status: "built" },
  "hr.payroll_cost": { id: "hr.payroll_cost", label: "Payroll cost", unit: "INR", source: "subledger", basis: "period_sum", reconcilesTo: { report: "pl", line: "pl.line.employee_benefits_expense" }, scope: "hr", status: "built" },
  "hr.headcount": { id: "hr.headcount", label: "Headcount", unit: "count", source: "operational", basis: "closing_balance", scope: "hr", status: "built" },
  // CH-12 (operational.ts): CRM figures from the opportunity and contract registers; members of pipeline value are stages.
  "crm.pipeline_value": { id: "crm.pipeline_value", label: "Pipeline value", unit: "INR", source: "operational", basis: "closing_balance", scope: "crm", status: "built" },
  "crm.win_rate": { id: "crm.win_rate", label: "Win rate", unit: "percent", source: "operational", basis: "ratio", scope: "crm", status: "built" },
  "crm.renewal_rate": { id: "crm.renewal_rate", label: "Renewal rate", unit: "percent", source: "operational", basis: "ratio", scope: "crm", status: "built" },
  "proj.on_time_rate": { id: "proj.on_time_rate", label: "On-time rate", unit: "percent", source: "operational", basis: "ratio", scope: "project", status: "built" },
  "proj.budget_burn": { id: "proj.budget_burn", label: "Budget burn", unit: "percent", source: "operational", basis: "ratio", scope: "project", status: "built" },
};

export const isMetricId = (v: unknown): v is MetricId => typeof v === "string" && (METRIC_IDS as readonly string[]).includes(v);

/** Roles that may read a scope; mirrors the path gates in middleware.ts. */
export const SCOPE_ROLES: Record<MetricScope, string[]> = {
  finance: ["finance", "admin", "master-admin"],
  sales: ["sales", "admin", "master-admin"],
  inventory: ["inventory", "finance", "admin", "master-admin"],
  manufacturing: ["manufacturing", "admin", "master-admin"],
  hr: ["hr", "admin", "master-admin"],
  crm: ["sales", "crm", "admin", "master-admin"],
  project: ["project", "admin", "master-admin"],
};
