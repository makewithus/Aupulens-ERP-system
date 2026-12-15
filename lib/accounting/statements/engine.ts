/**
 * ACC-12 statement engine (PRD §66.5): P&L, balance sheet, cash flow (indirect) and trial balance,
 * with Schedule III Division II rows from the class registry (§67.2b), columns by month, quarter,
 * year or total, comparatives (prior period, prior year, budget) and up to two dimension breakdowns.
 *
 * Amounts are integer paise throughout. Data comes from `getAccountBalances` (COA-06), which reads
 * `ledger_balances` / `journal_lines` only for tenants cut over by D13 (`isLedgerV2Reports`) and
 * posted journals otherwise; the engine reads the flag once and passes it to every column.
 *
 * Owner decisions D14 (2026-12-09): unclassified accounts are placed by legacy inference and
 * reported, unplaceable ones go on an "Unmapped accounts" row and fail the statement; a Suspense
 * balance is shown as a flagged line; until year-end close (ACC-15) exists, Other equity shows
 * retained earnings with the unclosed profit of earlier years, and the profit for the period
 * separately; the existing report routes stay as they are (screens move in ACC-14).
 */
import mongoose from "mongoose";
import Budget from "@/models/finance/Budget";
import JournalEntry from "@/models/finance/JournalEntry";
import LedgerBalance from "@/models/finance/LedgerBalance";
import JournalLine from "@/models/finance/JournalLine";
import { getAccountBalances } from "@/lib/accounting/accountBalances";
import { isLedgerV2Reports } from "@/lib/accounting/ledgerCutover";
import { REGISTRY_VERSION, getAccountClass, resolvePlLayer, type AccountClassId, type PlLayer } from "@/lib/accounting/classes/registry";
import { BUDGET_STATUS, DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { businessDayRange } from "@/lib/accounting/reportDate";
import { LINE_ORDER, UNMAPPED, classLineLabel, loadPlacements, type Placement } from "./placement";
import {
  budgetLabelRange,
  columnLabel,
  fiscalYearStartDay,
  priorPeriod,
  priorYear,
  splitRange,
  type ColumnMode,
  type DayRange,
} from "./periods";

export type StatementType = "pl" | "bs" | "cf" | "tb";
export type StatementView = "management" | "statutory";
export type CompareMode = "prior_period" | "prior_year" | "budget";

/** API name → `journal_lines.dimensions` key (ledgerStore ALLOWED_DIMENSION_KEYS). */
export const BREAKDOWN_DIMENSIONS = {
  department: "departmentId",
  branch: "branchId",
  project: "projectId",
  cost_center: "costCenterId",
  location: "locationId",
  segment: "segment",
  warehouse: "warehouseId",
} as const;
export type BreakdownDimension = keyof typeof BREAKDOWN_DIMENSIONS;

export const MAX_COLUMNS = 60;
export const MAPPING_VERSION = `IN_DIV2@registry-v${REGISTRY_VERSION}`;

export type StatementRequest = {
  tenantId: string;
  type: StatementType;
  view?: StatementView;
  from: string;
  to: string;
  columns?: ColumnMode;
  compare?: CompareMode | null;
  breakdown?: BreakdownDimension[];
  /** Filter on dimension values, keyed by API name. */
  filters?: Partial<Record<BreakdownDimension, string>>;
};

export type StatementColumn = {
  id: string;
  label: string;
  kind: "actual" | "comparative" | "variance" | "variance_pct";
  /** Days the amounts cover; a balance sheet or trial balance column is as at `to`. */
  from: string;
  to: string;
  dims: Record<string, string | null>;
  basis: "ledger" | "budget" | "derived";
};

export type StatementCell = { cellKey: string; amountMinor: number | null; amount: number | null };
export type StatementRow = {
  id: string;
  label: string;
  level: number;
  kind: "section" | "line" | "account" | "total";
  formula?: string;
  accountId?: string;
  accountCode?: string;
  cells: StatementCell[];
};
export type StatementValidation = {
  code: string;
  level: "error" | "warning" | "info";
  message: string;
  columnId?: string;
  accountIds?: string[];
};
export type Statement = {
  stamp: {
    statement: StatementType;
    view?: StatementView;
    layout: "IN_DIV2";
    mappingVersion: string;
    ledgerRevision: string;
    source: "ledger_store" | "posted_journals";
    basis: "POSTED";
    currency: "INR";
    from: string;
    to: string;
    columns: ColumnMode;
    compare: CompareMode | null;
    breakdown: BreakdownDimension[];
    filters: Record<string, string>;
  };
  status: "OK" | "FAILED";
  columns: StatementColumn[];
  rows: StatementRow[];
  validations: StatementValidation[];
};

export class StatementRequestError extends Error {}

export type AcctVals = { openingMinor: number; periodMinor: number; closingMinor: number };
export type ColumnData = Map<string, AcctVals>;
export type Vals = number[];
export type RowDraft = Omit<StatementRow, "cells"> & { values: Vals };
export type BuildResult = { rows: RowDraft[]; validations: StatementValidation[] };

const ZERO: AcctVals = { openingMinor: 0, periodMinor: 0, closingMinor: 0 };
const toAmount = (minor: number | null) => (minor === null ? null : minor / 100);
const sum = (rows: Vals[], n: number): Vals => rows.reduce((acc, v) => acc.map((x, i) => x + v[i]), new Array(n).fill(0));
const nonZero = (v: Vals) => v.some((x) => x !== 0);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
const byCode = (a: Placement, b: Placement) => a.code.localeCompare(b.code) || a.name.localeCompare(b.name) || a.accountId.localeCompare(b.accountId);
const lineRank = (line: string) => LINE_ORDER.get(line) ?? 1_000;

// ───────────────────────── cell keys (ACC-13 drill reads them back) ─────────────────────────

export type CellKeyPayload = {
  v: 1;
  s: StatementType;
  r: string;
  from: string;
  to: string;
  d: Record<string, string | null>;
  k: StatementColumn["kind"];
  rev: string;
  map: string;
  /** Compare mode, on comparative and variance cells only (ACC-13 needs it to rebuild them). */
  c?: CompareMode;
  /** Compact management-view flag for ACC-13 cellKey drill reconstruction. */
  vw?: "m";
};

export function encodeCellKey(p: CellKeyPayload): string {
  return Buffer.from(JSON.stringify(p)).toString("base64url");
}

export function decodeCellKey(key: string): CellKeyPayload | null {
  try {
    const p = JSON.parse(Buffer.from(key, "base64url").toString("utf8"));
    return p?.v === 1 && typeof p.r === "string" ? p : null;
  } catch {
    return null;
  }
}

// ───────────────────────── row helpers ─────────────────────────

function accountRows(prefix: string, level: number, items: Array<{ p: Placement; values: Vals }>): RowDraft[] {
  return items
    .filter((i) => nonZero(i.values))
    .sort((a, b) => byCode(a.p, b.p))
    .map(({ p, values }) => ({
      id: `${prefix}.acct.${p.accountId}`,
      label: p.code ? `${p.code} ${p.name}` : p.name,
      level,
      kind: "account" as const,
      accountId: p.accountId,
      accountCode: p.code || undefined,
      values,
    }));
}

type Entry = { group: string | null; line: string; subLine: string | null; p?: Placement; label?: string; id?: string; values: Vals };

/** Render entries as group → line → sub-line → account rows; lines and sub-lines are sums of what sits under them. */
function renderEntries(prefix: string, level: number, entries: Entry[], groupOrder: Array<string | null>, n: number) {
  const rows: RowDraft[] = [];
  const renderLines = (list: Entry[], lvl: number): RowDraft[] => {
    const out: RowDraft[] = [];
    const lines = [...new Set(list.map((e) => e.line))].sort((a, b) => lineRank(a) - lineRank(b) || a.localeCompare(b));
    for (const line of lines) {
      const inLine = list.filter((e) => e.line === line);
      const subs = [...new Set(inLine.filter((e) => e.subLine).map((e) => e.subLine as string))].sort((a, b) => lineRank(a) - lineRank(b) || a.localeCompare(b));
      const children: RowDraft[] = [];
      const parts: Vals[] = [];
      for (const sub of subs) {
        const inSub = inLine.filter((e) => e.subLine === sub);
        const v = sum(inSub.map((e) => e.values), n);
        parts.push(v);
        if (!nonZero(v)) continue;
        children.push({ id: `${prefix}.line.${slug(line)}.${slug(sub)}`, label: sub, level: lvl + 1, kind: "line", values: v });
        children.push(...entryRows(prefix, lvl + 2, inSub));
      }
      const direct = inLine.filter((e) => !e.subLine);
      parts.push(sum(direct.map((e) => e.values), n));
      children.push(...entryRows(prefix, lvl + 1, direct));
      const v = sum(parts, n);
      if (!nonZero(v) && children.length === 0) continue;
      out.push({ id: `${prefix}.line.${slug(line)}`, label: line, level: lvl, kind: "line", values: v }, ...children);
    }
    return out;
  };
  for (const group of groupOrder) {
    const inGroup = entries.filter((e) => e.group === group);
    if (group === null) {
      rows.push(...renderLines(inGroup, level));
      continue;
    }
    const v = sum(inGroup.map((e) => e.values), n);
    const id = `${prefix}.group.${slug(group)}`;
    const lines = renderLines(inGroup, level + 1);
    if (!lines.length) continue;
    rows.push({ id, label: group, level, kind: "section", values: v }, ...lines);
    rows.push({ id: `${id}.total`, label: `Total ${group.toLowerCase()}`, level, kind: "total", formula: `sum(${id})`, values: v });
  }
  return { rows, total: sum(entries.map((e) => e.values), n) };
}

function entryRows(prefix: string, level: number, list: Entry[]): RowDraft[] {
  const synthetic = list.filter((e) => !e.p && nonZero(e.values)).map((e) => ({
    id: `${prefix}.${e.id}`,
    label: e.label as string,
    level,
    kind: "line" as const,
    values: e.values,
  }));
  return [...accountRows(prefix, level, list.filter((e) => e.p).map((e) => ({ p: e.p as Placement, values: e.values }))), ...synthetic];
}

const isPL = (p: Placement) => p.element === "INCOME" || p.element === "EXPENSE";

function unmappedValidation(placements: Placement[], data: ColumnData[]): StatementValidation[] {
  const out: StatementValidation[] = [];
  const touched = (p: Placement) => data.some((d) => {
    const v = d.get(p.accountId);
    return Boolean(v && (v.closingMinor !== 0 || v.periodMinor !== 0 || v.openingMinor !== 0));
  });
  const unmapped = placements.filter((p) => p.classBasis === "unmapped" && touched(p));
  if (unmapped.length) {
    out.push({
      code: "UNMAPPED_ACCOUNT",
      level: "error",
      message: `${unmapped.length} account(s) with a balance have no class and nothing to infer one from; classify them (ACC-07) before these statements can be final.`,
      accountIds: unmapped.map((p) => p.accountId),
    });
  }
  const inferred = placements.filter((p) => p.classBasis === "inferred" && touched(p));
  if (inferred.length) {
    out.push({
      code: "INFERRED_CLASS",
      level: "warning",
      message: `${inferred.length} account(s) are placed by a class inferred from their legacy type, pending ACC-07 classification.`,
      accountIds: inferred.map((p) => p.accountId),
    });
  }
  return out;
}

// ───────────────────────── P&L ─────────────────────────

const PL_SPECIAL: AccountClassId[] = ["exceptional_item", "tax_expense", "oci_item"];

function buildPL(placements: Placement[], data: ColumnData[]): BuildResult {
  const n = data.length;
  const period = (p: Placement): Vals => data.map((d) => (d.get(p.accountId) ?? ZERO).periodMinor);
  const pl = placements.filter(isPL);
  const natural = (p: Placement): Vals => period(p).map((x) => (p.element === "INCOME" ? -x : x));
  const entries = (f: (p: Placement) => boolean): Entry[] => pl.filter(f).map((p) => ({ group: null, line: p.line as string, subLine: null, p, values: natural(p) }));

  const income = renderEntries("pl", 1, entries((p) => p.element === "INCOME"), [null], n);
  const expenses = renderEntries("pl", 1, entries((p) => p.element === "EXPENSE" && !PL_SPECIAL.includes(p.classId as AccountClassId)), [null], n);
  const special = (cls: AccountClassId, sign: 1 | -1) => {
    const list = pl.filter((p) => p.classId === cls).map((p) => ({ p, values: period(p).map((x) => sign * x) }));
    return { values: sum(list.map((i) => i.values), n), accounts: accountRows("pl", 1, list) };
  };
  const exceptional = special("exceptional_item", 1);
  const tax = special("tax_expense", 1);
  const oci = special("oci_item", -1);

  const pbeit = income.total.map((x, i) => x - expenses.total[i]);
  const pbt = pbeit.map((x, i) => x - exceptional.values[i]);
  const profit = pbt.map((x, i) => x - tax.values[i]);
  const tci = profit.map((x, i) => x + oci.values[i]);
  const line = classLineLabel;

  const rows: RowDraft[] = [
    { id: "pl.income", label: "Income", level: 0, kind: "section", values: income.total },
    ...income.rows,
    { id: "pl.total_income", label: "Total income", level: 0, kind: "total", formula: "sum(pl.income)", values: income.total },
    { id: "pl.expenses", label: "Expenses", level: 0, kind: "section", values: expenses.total },
    ...expenses.rows,
    { id: "pl.total_expenses", label: "Total expenses", level: 0, kind: "total", formula: "sum(pl.expenses)", values: expenses.total },
    { id: "pl.profit_before_exceptional_and_tax", label: "Profit before exceptional items and tax", level: 0, kind: "total", formula: "pl.total_income - pl.total_expenses", values: pbeit },
    { id: "pl.exceptional_items", label: line("exceptional_item"), level: 0, kind: "line", values: exceptional.values },
    ...exceptional.accounts,
    { id: "pl.profit_before_tax", label: "Profit before tax", level: 0, kind: "total", formula: "pl.profit_before_exceptional_and_tax - pl.exceptional_items", values: pbt },
    { id: "pl.tax_expense", label: line("tax_expense"), level: 0, kind: "line", values: tax.values },
    ...tax.accounts,
    { id: "pl.profit_for_the_period", label: "Profit for the period", level: 0, kind: "total", formula: "pl.profit_before_tax - pl.tax_expense", values: profit },
    { id: "pl.other_comprehensive_income", label: line("oci_item"), level: 0, kind: "line", values: oci.values },
    ...oci.accounts,
    { id: "pl.total_comprehensive_income", label: "Total comprehensive income for the period", level: 0, kind: "total", formula: "pl.profit_for_the_period + pl.other_comprehensive_income", values: tci },
  ];
  return { rows, validations: unmappedValidation(placements, data) };
}

function effectivePlLayer(p: Placement): PlLayer {
  if (p.plLayer) return p.plLayer;
  if (p.classId) {
    const resolved = resolvePlLayer(p.classId, p.subtype);
    if (resolved) return resolved;
  }
  return p.element === "INCOME" ? "REVENUE" : "OPEX";
}

/** §67.11.5 / §62.1.8 (AT-34): Management P&L layered into Revenue -> COGS -> Gross profit -> OPEX -> EBITDA -> D&A -> EBIT -> PBT -> Net profit. */
function buildManagementPL(placements: Placement[], data: ColumnData[]): BuildResult {
  const n = data.length;
  const period = (p: Placement): Vals => data.map((d) => (d.get(p.accountId) ?? ZERO).periodMinor);
  const pl = placements.filter(isPL);
  const layerBlock = (layer: PlLayer, sign: 1 | -1) => {
    const list = pl
      .filter((p) => effectivePlLayer(p) === layer)
      .map((p) => ({ p, values: period(p).map((x) => sign * x) }));
    return { values: sum(list.map((i) => i.values), n), accounts: accountRows("pl", 1, list) };
  };

  const revenue = layerBlock("REVENUE", -1);
  const cogs = layerBlock("COGS", 1);
  const opex = layerBlock("OPEX", 1);
  const da = layerBlock("D_AND_A", 1);
  const otherIncome = layerBlock("OTHER_INCOME", -1);
  const finance = layerBlock("FINANCE", 1);
  const exceptional = layerBlock("EXCEPTIONAL", 1);
  const tax = layerBlock("TAX", 1);
  const oci = layerBlock("OCI", -1);

  const grossProfit = revenue.values.map((x, i) => x - cogs.values[i]);
  const ebitda = grossProfit.map((x, i) => x - opex.values[i]);
  const ebit = ebitda.map((x, i) => x - da.values[i]);
  const pbt = ebit.map((x, i) => x + otherIncome.values[i] - finance.values[i] - exceptional.values[i]);
  const profit = pbt.map((x, i) => x - tax.values[i]);
  const tci = profit.map((x, i) => x + oci.values[i]);

  const rows: RowDraft[] = [
    { id: "pl.mgmt.revenue", label: "Revenue from operations", level: 0, kind: "section", values: revenue.values },
    ...revenue.accounts,
    { id: "pl.mgmt.cogs", label: "Cost of goods sold", level: 0, kind: "section", values: cogs.values },
    ...cogs.accounts,
    { id: "pl.mgmt.gross_profit", label: "Gross profit", level: 0, kind: "total", formula: "pl.mgmt.revenue - pl.mgmt.cogs", values: grossProfit },
    { id: "pl.mgmt.opex", label: "Operating expenses", level: 0, kind: "section", values: opex.values },
    ...opex.accounts,
    { id: "pl.mgmt.ebitda", label: "EBITDA", level: 0, kind: "total", formula: "pl.mgmt.gross_profit - pl.mgmt.opex", values: ebitda },
    { id: "pl.mgmt.da", label: "Depreciation and amortisation", level: 0, kind: "line", values: da.values },
    ...da.accounts,
    { id: "pl.mgmt.ebit", label: "Operating profit (EBIT)", level: 0, kind: "total", formula: "pl.mgmt.ebitda - pl.mgmt.da", values: ebit },
    { id: "pl.mgmt.other_income", label: "Other income", level: 0, kind: "line", values: otherIncome.values },
    ...otherIncome.accounts,
    { id: "pl.mgmt.finance", label: "Finance costs", level: 0, kind: "line", values: finance.values },
    ...finance.accounts,
    { id: "pl.mgmt.exceptional", label: "Exceptional items", level: 0, kind: "line", values: exceptional.values },
    ...exceptional.accounts,
    { id: "pl.profit_before_tax", label: "Profit before tax", level: 0, kind: "total", formula: "pl.mgmt.ebit + pl.mgmt.other_income - pl.mgmt.finance - pl.mgmt.exceptional", values: pbt },
    { id: "pl.tax_expense", label: classLineLabel("tax_expense"), level: 0, kind: "line", values: tax.values },
    ...tax.accounts,
    { id: "pl.profit_for_the_period", label: "Net profit (Profit for the period)", level: 0, kind: "total", formula: "pl.profit_before_tax - pl.tax_expense", values: profit },
    { id: "pl.other_comprehensive_income", label: classLineLabel("oci_item"), level: 0, kind: "line", values: oci.values },
    ...oci.accounts,
    { id: "pl.total_comprehensive_income", label: "Total comprehensive income for the period", level: 0, kind: "total", formula: "pl.profit_for_the_period + pl.other_comprehensive_income", values: tci },
  ];
  return { rows, validations: unmappedValidation(placements, data) };
}


// ───────────────────────── Balance sheet ─────────────────────────

const SUSPENSE_LINE = "Suspense (must be cleared)";
const SUSPENSE_DEBIT_LINE = "Suspense, debit balance (must be cleared)";
const UNMAPPED_LINE = "Unmapped accounts (no class)";

function buildBS(placements: Placement[], data: ColumnData[], columnIds: string[]): BuildResult {
  const n = data.length;
  const get = (p: Placement, f: keyof AcctVals): Vals => data.map((d) => (d.get(p.accountId) ?? ZERO)[f]);
  const assets: Entry[] = [];
  const equity: Entry[] = [];
  const liabilities: Entry[] = [];
  const earlier: Vals[] = [];
  const current: Vals[] = [];
  const ociNow: Vals[] = [];

  for (const p of placements) {
    const closing = get(p, "closingMinor");
    if (p.classId === "suspense") {
      assets.push({ group: "Current assets", line: SUSPENSE_DEBIT_LINE, subLine: null, p, values: closing.map((x) => Math.max(x, 0)) });
      liabilities.push({ group: "Current liabilities", line: SUSPENSE_LINE, subLine: null, p, values: closing.map((x) => Math.max(-x, 0)) });
    } else if (p.classBasis === "unmapped" || !p.element) {
      assets.push({ group: null, line: UNMAPPED_LINE, subLine: null, p, values: closing });
    } else if (isPL(p)) {
      earlier.push(get(p, "openingMinor").map((x) => -x));
      (p.classId === "oci_item" ? ociNow : current).push(get(p, "periodMinor").map((x) => -x));
    } else {
      const e: Entry = { group: p.group, line: p.line ?? p.name, subLine: p.subLine, p, values: p.element === "ASSET" ? closing : closing.map((x) => -x) };
      (p.element === "ASSET" ? assets : p.element === "EQUITY" ? equity : liabilities).push(e);
    }
  }
  const retained = classLineLabel("retained_earnings");
  const otherEquity = classLineLabel("reserves");
  equity.push(
    { group: null, line: otherEquity, subLine: retained, id: "unclosed_earlier_profit", label: "Unclosed profit of earlier years (until year-end close)", values: sum(earlier, n) },
    { group: null, line: otherEquity, subLine: null, id: "profit_for_the_period", label: "Profit for the period", values: sum(current, n) },
    { group: null, line: otherEquity, subLine: null, id: "oci_for_the_period", label: "Other comprehensive income for the period", values: sum(ociNow, n) },
  );

  const a = renderEntries("bs", 1, assets, ["Non-current assets", "Current assets", null], n);
  const eq = renderEntries("bs", 2, equity, [null], n);
  const li = renderEntries("bs", 2, liabilities, ["Non-current liabilities", "Current liabilities", null], n);
  const eqLi = eq.total.map((x, i) => x + li.total[i]);

  const validations = unmappedValidation(placements, data);
  const suspense = placements.filter((p) => p.classId === "suspense" && nonZero(get(p, "closingMinor")));
  if (suspense.length) {
    validations.push({ code: "SUSPENSE_BALANCE", level: "warning", message: "Suspense has a balance; it must be cleared before the period can close.", accountIds: suspense.map((p) => p.accountId) });
  }
  a.total.forEach((x, i) => {
    if (x !== eqLi[i]) {
      validations.push({ code: "BS_NOT_BALANCED", level: "error", columnId: columnIds[i], message: `Total assets ${x / 100} differ from total equity and liabilities ${eqLi[i] / 100}.` });
    }
  });

  const rows: RowDraft[] = [
    { id: "bs.assets", label: "Assets", level: 0, kind: "section", values: a.total },
    ...a.rows,
    { id: "bs.total_assets", label: "Total assets", level: 0, kind: "total", formula: "sum(bs.assets)", values: a.total },
    { id: "bs.equity_and_liabilities", label: "Equity and liabilities", level: 0, kind: "section", values: eqLi },
    { id: "bs.equity", label: "Equity", level: 1, kind: "section", values: eq.total },
    ...eq.rows,
    { id: "bs.total_equity", label: "Total equity", level: 1, kind: "total", formula: "sum(bs.equity)", values: eq.total },
    { id: "bs.liabilities", label: "Liabilities", level: 1, kind: "section", values: li.total },
    ...li.rows,
    { id: "bs.total_liabilities", label: "Total liabilities", level: 1, kind: "total", formula: "sum(bs.liabilities)", values: li.total },
    { id: "bs.total_equity_and_liabilities", label: "Total equity and liabilities", level: 0, kind: "total", formula: "bs.total_equity + bs.total_liabilities", values: eqLi },
  ];
  return { rows, validations };
}


// ───────────────────────── Cash flow (indirect) ─────────────────────────

function buildCF(placements: Placement[], data: ColumnData[], columnIds: string[]): BuildResult {
  const n = data.length;
  const get = (p: Placement, f: keyof AcctVals): Vals => data.map((d) => (d.get(p.accountId) ?? ZERO)[f]);
  const cashEffect = (list: Placement[]) => sum(list.map((p) => get(p, "periodMinor").map((x) => -x)), n);
  const bs = placements.filter((p) => !isPL(p) && p.classBasis !== "unmapped" && p.element);
  const pl = placements.filter(isPL);
  const cash = bs.filter((p) => p.cashFlow === "CASH");

  const pbt = cashEffect(pl.filter((p) => p.classId !== "tax_expense" && p.classId !== "oci_item"));
  const financeCost = cashEffect(pl.filter((p) => p.classId === "finance_cost")).map((x) => -x);
  const byClass = (section: Placement["cashFlow"], label: (cls: AccountClassId, element: string) => string, prefix: string) => {
    const classes = [...new Set(bs.filter((p) => p.cashFlow === section).map((p) => p.classId as AccountClassId))];
    return classes
      .map((cls) => {
        const list = bs.filter((p) => p.classId === cls);
        return { id: `cf.${prefix}.${cls}`, label: label(cls, list[0].element as string), level: 2, kind: "line" as const, values: cashEffect(list) };
      })
      .filter((r) => nonZero(r.values));
  };
  const classLabel = (cls: AccountClassId) => getAccountClass(cls)?.label ?? String(cls);
  const noncash = byClass("OPERATING_NONCASH", (c) => `Movement in ${classLabel(c).toLowerCase()}`, "noncash");
  const wc = byClass("OPERATING_WC", (c, el) => (el === "ASSET" ? `(Increase)/decrease in ${classLabel(c).toLowerCase()}` : `Increase/(decrease) in ${classLabel(c).toLowerCase()}`), "wc");
  const investing = byClass("INVESTING", (c) => `Net (purchase)/sale of ${classLabel(c).toLowerCase()}`, "investing");
  const financing = byClass("FINANCING", (c, el) => (el === "EQUITY" ? `Net movement in ${classLabel(c).toLowerCase()}` : `Net proceeds/(repayment) of ${classLabel(c).toLowerCase()}`), "financing");
  const tax = cashEffect(pl.filter((p) => p.classId === "tax_expense"));
  const oci = cashEffect(pl.filter((p) => p.classId === "oci_item"));
  const otherList = [...bs.filter((p) => p.cashFlow === "NONE"), ...placements.filter((p) => p.classBasis === "unmapped" || !p.element)];
  const other = cashEffect(otherList);

  const opBeforeWc = sum([pbt, financeCost, ...noncash.map((r) => r.values)], n);
  const generated = sum([opBeforeWc, ...wc.map((r) => r.values)], n);
  const operating = sum([generated, tax, oci, other], n);
  const investingTotal = sum(investing.map((r) => r.values), n);
  const financingTotal = sum([...financing.map((r) => r.values), financeCost.map((x) => -x)], n);
  const net = sum([operating, investingTotal, financingTotal], n);
  const opening = sum(cash.map((p) => get(p, "openingMinor")), n);
  const closing = sum(cash.map((p) => get(p, "closingMinor")), n);

  const validations = unmappedValidation(placements, data);
  net.forEach((x, i) => {
    if (opening[i] + x !== closing[i]) {
      validations.push({ code: "CF_NOT_RECONCILED", level: "error", columnId: columnIds[i], message: `Opening cash ${opening[i] / 100} plus net change ${x / 100} is not closing cash ${closing[i] / 100}.` });
    }
  });
  if (nonZero(other)) {
    validations.push({ code: "CF_OTHER_MOVEMENTS", level: "warning", message: "Some movements have no cash flow class (retained earnings, suspense, opening difference or unmapped accounts).", accountIds: otherList.filter((p) => nonZero(get(p, "periodMinor"))).map((p) => p.accountId) });
  }

  const line = (id: string, label: string, values: Vals, level = 1): RowDraft[] => (nonZero(values) ? [{ id, label, level, kind: "line", values }] : []);
  const rows: RowDraft[] = [
    { id: "cf.operating", label: "Cash flows from operating activities", level: 0, kind: "section", values: operating },
    { id: "cf.profit_before_tax", label: "Profit before tax", level: 1, kind: "line", values: pbt },
    { id: "cf.adjustments", label: "Adjustments for non-cash and financing items", level: 1, kind: "section", values: sum([financeCost, ...noncash.map((r) => r.values)], n) },
    ...line("cf.add_finance_costs", "Add: finance costs", financeCost, 2),
    ...noncash,
    { id: "cf.operating_before_wc", label: "Operating profit before working capital changes", level: 1, kind: "total", formula: "cf.profit_before_tax + sum(cf.adjustments)", values: opBeforeWc },
    { id: "cf.working_capital", label: "Working capital changes", level: 1, kind: "section", values: sum(wc.map((r) => r.values), n) },
    ...wc,
    { id: "cf.cash_generated", label: "Cash generated from operations", level: 1, kind: "total", formula: "cf.operating_before_wc + sum(cf.working_capital)", values: generated },
    ...line("cf.income_tax", "Income tax for the period (paid or provided; provisions move in working capital)", tax),
    ...line("cf.oci_items", "Other comprehensive income items (non-cash)", oci),
    ...line("cf.other_movements", "Other movements without a cash flow class", other),
    { id: "cf.net_operating", label: "Net cash from operating activities (A)", level: 0, kind: "total", formula: "cf.cash_generated + cf.income_tax + cf.oci_items + cf.other_movements", values: operating },
    { id: "cf.investing", label: "Cash flows from investing activities", level: 0, kind: "section", values: investingTotal },
    ...investing,
    { id: "cf.net_investing", label: "Net cash from investing activities (B)", level: 0, kind: "total", formula: "sum(cf.investing)", values: investingTotal },
    { id: "cf.financing", label: "Cash flows from financing activities", level: 0, kind: "section", values: financingTotal },
    ...financing,
    ...line("cf.finance_costs_paid", "Finance costs paid", financeCost.map((x) => -x), 2),
    { id: "cf.net_financing", label: "Net cash from financing activities (C)", level: 0, kind: "total", formula: "sum(cf.financing)", values: financingTotal },
    { id: "cf.net_change", label: "Net increase/(decrease) in cash and cash equivalents (A + B + C)", level: 0, kind: "total", formula: "cf.net_operating + cf.net_investing + cf.net_financing", values: net },
    { id: "cf.opening_cash", label: "Cash and cash equivalents at the beginning of the period", level: 0, kind: "line", values: opening },
    { id: "cf.closing_cash", label: "Cash and cash equivalents at the end of the period", level: 0, kind: "total", formula: "cf.opening_cash + cf.net_change", values: closing },
  ];
  return { rows, validations };
}

// ───────────────────────── Trial balance ─────────────────────────

const TB_SECTIONS: Array<[Placement["element"] | "UNMAPPED", string]> = [
  ["ASSET", "Assets"], ["LIABILITY", "Liabilities"], ["EQUITY", "Equity"], ["INCOME", "Income"], ["EXPENSE", "Expenses"], ["UNMAPPED", UNMAPPED_LINE],
];

/** Amounts are closing balances, debit positive and credit negative. */
function buildTB(placements: Placement[], data: ColumnData[], columnIds: string[]): BuildResult {
  const n = data.length;
  const closing = (p: Placement): Vals => data.map((d) => (d.get(p.accountId) ?? ZERO).closingMinor);
  const rows: RowDraft[] = [];
  for (const [element, label] of TB_SECTIONS) {
    const list = placements.filter((p) => (element === "UNMAPPED" ? p.classBasis === "unmapped" || !p.element : p.classBasis !== "unmapped" && p.element === element));
    const items = list.map((p) => ({ p, values: closing(p) }));
    const v = sum(items.map((i) => i.values), n);
    const accts = accountRows("tb", 1, items);
    if (!accts.length) continue;
    rows.push({ id: `tb.${slug(label)}`, label, level: 0, kind: "section", values: v }, ...accts);
  }
  const all = placements.map(closing);
  const debit = sum(all.map((v) => v.map((x) => Math.max(x, 0))), n);
  const credit = sum(all.map((v) => v.map((x) => Math.max(-x, 0))), n);
  const diff = debit.map((x, i) => x - credit[i]);
  rows.push(
    { id: "tb.total_debit", label: "Total debit balances", level: 0, kind: "total", formula: "sum(positive balances)", values: debit },
    { id: "tb.total_credit", label: "Total credit balances", level: 0, kind: "total", formula: "sum(negative balances)", values: credit },
    { id: "tb.difference", label: "Difference", level: 0, kind: "total", formula: "tb.total_debit - tb.total_credit", values: diff },
  );
  const validations = unmappedValidation(placements, data);
  diff.forEach((x, i) => {
    if (x !== 0) validations.push({ code: "TB_NOT_BALANCED", level: "error", columnId: columnIds[i], message: `Debit and credit balances differ by ${x / 100}.` });
  });
  return { rows, validations };
}

// ───────────────────────── data loading ─────────────────────────

/** ACC-15: the P&L and cash flow leave the year-end closing journal out (it is not trading); BS and TB keep it. */
export const YEAR_END_CLOSE_ORIGINS = ["year_end_close"];
export const excludesYearEndClose = (type: StatementType) => type === "pl" || type === "cf";

export async function loadColumnData(tenantId: string, range: DayRange, dims: Record<string, string | null>, ledgerStoreActive: boolean, type?: StatementType): Promise<ColumnData> {
  const excludeOrigins = type && excludesYearEndClose(type) ? YEAR_END_CLOSE_ORIGINS : undefined;
  const report = await getAccountBalances(tenantId, { from: range.from, to: range.to, includeInactive: true, dims, ledgerStoreActive, excludeOrigins });
  const out: ColumnData = new Map();
  for (const r of report.accounts) {
    for (const v of [r.openingMinor, r.periodNetMinor, r.closingMinor]) {
      if (!Number.isSafeInteger(v)) throw new Error(`Statement amount for account ${r.id} is not an integer number of paise.`);
    }
    out.set(r.id, { openingMinor: r.openingMinor, periodMinor: r.periodNetMinor, closingMinor: r.closingMinor });
  }
  return out;
}

/** P&L budget for a column: active budgets' amounts whose period lies wholly inside it, in the ledger's debit-positive sign. */
export async function loadBudgetData(tenantId: string, range: DayRange, placements: Map<string, Placement>): Promise<ColumnData> {
  const startYear = Number(fiscalYearStartDay(range.from).slice(0, 4));
  const endYear = Number(fiscalYearStartDay(range.to).slice(0, 4));
  const labels: string[] = [];
  for (let y = startYear; y <= endYear; y++) labels.push(`Apr ${y} - Mar ${y + 1}`);
  const budgets = await Budget.find({ tenantId, status: BUDGET_STATUS.ACTIVE, fiscalYear: { $in: labels } })
    .sort({ updatedAt: -1, _id: -1 })
    .lean<Array<Record<string, any>>>();
  const chosen = new Map<string, Record<string, any>>();
  for (const b of budgets) if (!chosen.has(b.fiscalYear)) chosen.set(b.fiscalYear, b); // latest active budget per FY
  const out: ColumnData = new Map();
  for (const b of chosen.values()) {
    for (const line of b.lines ?? []) {
      const p = placements.get(String(line.accountId));
      if (!p || !isPL(p)) continue;
      for (const a of line.amounts ?? []) {
        const r = budgetLabelRange(String(a.periodLabel), String(b.fiscalYear));
        if (!r || r.from < range.from || r.to > range.to) continue;
        const minor = Math.round(Number(a.amount || 0) * 100);
        const prev = out.get(p.accountId) ?? { ...ZERO };
        const signed = p.element === "INCOME" ? -minor : minor;
        out.set(p.accountId, { openingMinor: 0, periodMinor: prev.periodMinor + signed, closingMinor: prev.closingMinor + signed });
      }
    }
  }
  return out;
}

export async function ledgerRevision(tenantId: string, ledgerStoreActive: boolean): Promise<string> {
  if (ledgerStoreActive) {
    const [r] = await LedgerBalance.aggregate<{ lines: number }>([{ $match: { tenantId } }, { $group: { _id: null, lines: { $sum: "$lineCount" } } }]);
    return `ledger:${r?.lines ?? 0}`;
  }
  return `posted:${await JournalEntry.countDocuments({ tenantId, status: DOCUMENT_STATUS.POSTED })}`;
}

async function dimensionValues(tenantId: string, key: string, range: DayRange, ledgerStoreActive: boolean): Promise<string[]> {
  if (!ledgerStoreActive) return []; // posted journals carry no dimensions
  const bounds = businessDayRange(range.from, range.to);
  const values = await JournalLine.distinct(`dimensions.${key}`, { tenantId, ...(bounds ? { accountingDate: bounds } : {}) });
  return values.map(String).sort();
}

// ───────────────────────── entry point ─────────────────────────

/** Rows of one statement over the given columns of account data (ACC-13 rebuilds single cells with it). */
export function buildRows(
  type: StatementType,
  placements: Placement[],
  data: ColumnData[],
  ids: string[],
  options?: { view?: StatementView },
): BuildResult {
  const built = type === "pl"
    ? (options?.view === "management" ? buildManagementPL(placements, data) : buildPL(placements, data))
    : type === "bs" ? buildBS(placements, data, ids)
      : type === "cf" ? buildCF(placements, data, ids)
        : buildTB(placements, data, ids);
  // F19: negating a zero gives -0; `+ 0` turns it into 0 so in-process callers compare cleanly.
  for (const r of built.rows) r.values = r.values.map((x) => x + 0);
  return built;
}

/** Accounts that have amounts but no account document (deleted) are unmapped. Returns placements in row order. */
export function placementsWithUnknown(placementMap: Map<string, Placement>, data: ColumnData[]): Placement[] {
  for (const d of data) {
    for (const id of d.keys()) {
      if (!placementMap.has(id) && mongoose.isValidObjectId(id)) placementMap.set(id, { accountId: id, code: "", name: `Unknown account ${id}`, ...UNMAPPED });
    }
  }
  return [...placementMap.values()].sort(byCode);
}

export async function buildStatement(req: StatementRequest): Promise<Statement> {
  const mode = req.columns ?? "total";
  const view: StatementView = req.view ?? "statutory";
  const compare = req.compare ?? null;
  const breakdown = req.breakdown ?? [];
  if (req.from > req.to) throw new StatementRequestError("from must not be after to");
  if (breakdown.length > 2) throw new StatementRequestError("At most two breakdown dimensions are allowed.");
  if (new Set(breakdown).size !== breakdown.length) throw new StatementRequestError("A breakdown dimension is repeated.");
  if (compare === "budget" && req.type !== "pl") throw new StatementRequestError("Budget comparison is available on the P&L only.");
  if (compare === "budget" && breakdown.length) throw new StatementRequestError("Budgets have no dimensions, so budget comparison cannot be broken down.");
  for (const d of breakdown) if (req.filters?.[d]) throw new StatementRequestError(`${d} is both filtered and broken down.`);

  const { tenantId } = req;
  const ledgerStoreActive = await isLedgerV2Reports(tenantId); // D13: one answer for every column
  const [placementMap, rev] = await Promise.all([loadPlacements(tenantId), ledgerRevision(tenantId, ledgerStoreActive)]);
  const baseDims: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(req.filters ?? {})) if (v) baseDims[BREAKDOWN_DIMENSIONS[k as BreakdownDimension]] = v;

  let combos: Array<Record<string, string | null>> = [{}];
  for (const d of breakdown) {
    const key = BREAKDOWN_DIMENSIONS[d];
    const values = [...(await dimensionValues(tenantId, key, { from: req.from, to: req.to }, ledgerStoreActive)), null];
    combos = combos.flatMap((c) => values.map((v) => ({ ...c, [key]: v })));
  }

  const periods = splitRange(req.from, req.to, mode);
  const perBase = compare ? 4 : 1;
  if (periods.length * combos.length * perBase > MAX_COLUMNS) {
    throw new StatementRequestError(`That request needs more than ${MAX_COLUMNS} columns; narrow the range, columns or breakdown.`);
  }

  // A balance sheet or trial balance column is as at its end; its data range starts at that FY's start (equity split).
  const asAt = req.type === "bs" || req.type === "tb";
  const dataRange = (r: DayRange): DayRange => (asAt ? { from: fiscalYearStartDay(r.to), to: r.to } : r);
  const dimLabel = (dims: Record<string, string | null>) =>
    Object.entries(dims).filter(([k]) => !(k in baseDims)).map(([k, v]) => `${k.replace(/Id$/, "")}: ${v ?? "unassigned"}`).join(", ");

  type DataCol = { col: StatementColumn; data: ColumnData };
  const dataCols: DataCol[] = [];
  const outCols: Array<StatementColumn & { srcA?: number; srcB?: number; src?: number }> = [];
  for (const period of periods) {
    for (const combo of combos) {
      const dims = { ...baseDims, ...combo };
      const suffix = dimLabel(dims);
      const label = columnLabel(period, mode) + (suffix ? ` · ${suffix}` : "");
      const idBase = `c${dataCols.length}`;
      const actual: StatementColumn = { id: idBase, label, kind: "actual", ...(asAt ? dataRange(period) : period), dims, basis: "ledger" };
      dataCols.push({ col: actual, data: await loadColumnData(tenantId, dataRange(period), dims, ledgerStoreActive, req.type) });
      const a = dataCols.length - 1;
      outCols.push({ ...actual, src: a });
      if (!compare) continue;
      const cmpRange = compare === "prior_year" ? priorYear(period) : compare === "prior_period" ? priorPeriod(period) : period;
      const cmpData = compare === "budget"
        ? await loadBudgetData(tenantId, period, placementMap)
        : await loadColumnData(tenantId, dataRange(cmpRange), dims, ledgerStoreActive, req.type);
      const cmpCol: StatementColumn = {
        id: `${idBase}.cmp`,
        label: `${compare === "budget" ? "Budget" : compare === "prior_year" ? "Prior year" : "Prior period"} · ${columnLabel(cmpRange, mode)}`,
        kind: "comparative",
        ...(asAt ? dataRange(cmpRange) : cmpRange),
        dims,
        basis: compare === "budget" ? "budget" : "ledger",
      };
      dataCols.push({ col: cmpCol, data: cmpData });
      const b = dataCols.length - 1;
      outCols.push({ ...cmpCol, src: b });
      outCols.push({ id: `${idBase}.var`, label: "Variance (₹)", kind: "variance", from: period.from, to: period.to, dims, basis: "derived", srcA: a, srcB: b });
      outCols.push({ id: `${idBase}.varpct`, label: "Variance (%)", kind: "variance_pct", from: period.from, to: period.to, dims, basis: "derived", srcA: a, srcB: b });
    }
  }

  const data = dataCols.map((d) => d.data);
  const placements = placementsWithUnknown(placementMap, data);
  const ids = dataCols.map((d) => d.col.id);
  const built = buildRows(req.type, placements, data, ids, { view });
  // A budget column is not a ledger column: its balance checks would only repeat the budget's own gaps.
  const validations = built.validations.filter((v) => !v.columnId || dataCols.find((d) => d.col.id === v.columnId)?.col.basis === "ledger");

  const rows: StatementRow[] = built.rows.map((r) => {
    const { values, ...rest } = r;
    const cells = outCols.map((c) => {
      let minor: number | null;
      if (c.kind === "variance") minor = values[c.srcA as number] - values[c.srcB as number];
      else if (c.kind === "variance_pct") {
        const base = values[c.srcB as number];
        minor = base === 0 ? null : Math.round(((values[c.srcA as number] - base) / Math.abs(base)) * 10_000); // basis points
      } else minor = values[c.src as number];
      if (minor !== null) minor += 0; // F19: no -0 (a variance of 0 - 0 can be -0)
      const cellKey = encodeCellKey({
        v: 1,
        s: req.type,
        r: r.id,
        from: c.from,
        to: c.to,
        d: c.dims,
        k: c.kind,
        rev,
        map: MAPPING_VERSION,
        ...(compare && c.kind !== "actual" ? { c: compare } : {}),
        ...(view === "management" ? { vw: "m" as const } : {}),
      });
      return c.kind === "variance_pct"
        ? { cellKey, amountMinor: null, amount: minor === null ? null : minor / 100 } // percent with two decimals
        : { cellKey, amountMinor: minor, amount: toAmount(minor) };
    });
    return { ...rest, cells };
  });

  return {
    stamp: {
      statement: req.type,
      view,
      layout: "IN_DIV2",
      mappingVersion: MAPPING_VERSION,
      ledgerRevision: rev,
      source: ledgerStoreActive ? "ledger_store" : "posted_journals",
      basis: "POSTED",
      currency: "INR",
      from: req.from,
      to: req.to,
      columns: mode,
      compare,
      breakdown,
      filters: Object.fromEntries(Object.entries(req.filters ?? {}).filter(([, v]) => Boolean(v))) as Record<string, string>,
    },
    status: validations.some((v) => v.level === "error") ? "FAILED" : "OK",
    columns: outCols.map(({ src: _s, srcA: _a, srcB: _b, ...c }) => c),
    rows,
    validations,
  };
}
