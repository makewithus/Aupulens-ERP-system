/**
 * ACC-13 drill-down (PRD §66.5): every statement cell opens L1 accounts → L2 ledger lines → L3 journal → L4 source.
 *
 * L1 rebuilds the clicked column with the ACC-12 engine and splits the cell by account. Every statement row is a
 * sum of per-account terms (P&L, BS incl. the suspense split and the equity split, CF, TB debit/credit totals), so
 * an account's share of a cell is the row rebuilt from that account alone, and the shares add up to the cell exactly.
 * L2 reads `journal_lines` for tenants cut over by D13 (`isLedgerV2Reports`) and posted `JournalEntry` lines
 * otherwise, and ties its own line totals back to the account's share of the cell.
 *
 * Revisions: a key from an older mapping version is refused (409: row ids may mean something else); a key from an
 * older ledger revision is served from the current ledger with `stale: true`, so the screen can offer a refresh.
 */
import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import Expense from "@/models/finance/Expense";
import Invoice from "@/models/finance/Invoice";
import Payroll from "@/models/hr/Payroll";
import StockMove from "@/models/inventory/StockMove";
import Payment from "@/models/sales/Payment";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import { dimensionsFilter } from "@/lib/accounting/accountBalances";
import { isLedgerV2Reports } from "@/lib/accounting/ledgerCutover";
import { toMinor } from "@/lib/accounting/postingGuard";
import { BUSINESS_TIMEZONE, businessDate, businessDayRange } from "@/lib/accounting/reportDate";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import {
  BREAKDOWN_DIMENSIONS,
  MAPPING_VERSION,
  buildRows,
  decodeCellKey,
  encodeCellKey,
  ledgerRevision,
  loadBudgetData,
  loadColumnData,
  excludesYearEndClose,
  YEAR_END_CLOSE_ORIGINS,
  placementsWithUnknown,
  type AcctVals,
  type CellKeyPayload,
  type ColumnData,
  type CompareMode,
  type RowDraft,
  type StatementType,
} from "./engine";
import { loadPlacements, type Placement } from "./placement";
import { fiscalYearStartDay, isDay, priorPeriod, priorYear, type DayRange } from "./periods";
import { inrMinor } from "@/lib/accounting/fxRate";

export class DrillError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export type DrillLevel = "accounts" | "lines";
export type DrillGroupBy = "origin" | "party" | "day";
export type DrillOptions = {
  level?: DrillLevel; accountId?: string; groupBy?: DrillGroupBy; cursor?: string; limit?: number;
  /** Server-side xlsx export only (never read from a request): one page of up to this many lines. */
  exportRows?: number;
};

const TYPES: StatementType[] = ["pl", "bs", "cf", "tb"];
const KINDS: CellKeyPayload["k"][] = ["actual", "comparative", "variance", "variance_pct"];
const COMPARES: CompareMode[] = ["prior_period", "prior_year", "budget"];
const DIM_KEYS = new Set<string>(Object.values(BREAKDOWN_DIMENSIONS));
export const DRILL_PAGE_DEFAULT = 100;
export const DRILL_PAGE_MAX = 200;
/** ACC-14 (D15.2): most lines in one drill or ledger xlsx file. */
export const DRILL_EXPORT_MAX = 10_000;

const rupees = (minor: number | null) => (minor === null ? null : minor / 100);
const isObjectIdString = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{24}$/i.test(v);

/** Decode and check a cell key from the client; nothing in it is trusted beyond its shape. */
export function parseCellKey(key: string, type?: string): CellKeyPayload {
  const bad = (m: string) => new DrillError(400, "INVALID_CELL_KEY", m);
  if (typeof key !== "string" || !key || key.length > 4_000) throw bad("cellKey is missing or too long.");
  const p = decodeCellKey(key);
  if (!p) throw bad("cellKey is not a statement cell key.");
  if (!TYPES.includes(p.s)) throw bad("cellKey names an unknown statement.");
  if (type && p.s !== type) throw bad("cellKey belongs to another statement.");
  if (!isDay(p.from) || !isDay(p.to) || p.from > p.to) throw bad("cellKey has an invalid period.");
  if (!KINDS.includes(p.k)) throw bad("cellKey has an unknown column kind.");
  if (p.k !== "actual" && !COMPARES.includes(p.c as CompareMode)) throw bad("A comparative or variance cellKey must carry its compare mode.");
  if (p.c === "budget" && p.s !== "pl") throw bad("Budget cells exist on the P&L only.");
  if (typeof p.rev !== "string" || typeof p.map !== "string") throw bad("cellKey has no revision stamp.");
  if (!p.r.startsWith(`${p.s}.`) || p.r.length > 200) throw bad("cellKey names a row of another statement.");
  if (!p.d || typeof p.d !== "object" || Array.isArray(p.d)) throw bad("cellKey has invalid dimension filters.");
  for (const [k, v] of Object.entries(p.d)) {
    if (!DIM_KEYS.has(k) || !(v === null || (typeof v === "string" && v.length <= 200))) throw bad("cellKey has invalid dimension filters.");
  }
  return p;
}

// ───────────────────────── L1: rebuild the cell ─────────────────────────

type CellModel = {
  datas: ColumnData[];
  /** The cell's value from a row's per-column values. */
  value: (v: number[]) => number | null;
  /** Ledger range of a drillable (actual or ledger comparative) cell; null for budget and variance cells. */
  ledgerRange: DayRange | null;
  inputs?: Array<{ label: string; key: CellKeyPayload; col: number }>;
};

async function cellModel(tenantId: string, p: CellKeyPayload, placementMap: Map<string, Placement>, active: boolean): Promise<CellModel> {
  const asAt = p.s === "bs" || p.s === "tb";
  const dataRange = (r: DayRange): DayRange => (asAt ? { from: fiscalYearStartDay(r.to), to: r.to } : r);
  const range = { from: p.from, to: p.to };
  if (p.k === "actual" || p.k === "comparative") {
    const budget = p.k === "comparative" && p.c === "budget";
    const data = budget ? await loadBudgetData(tenantId, range, placementMap) : await loadColumnData(tenantId, range, p.d, active, p.s);
    return { datas: [data], value: (v) => v[0], ledgerRange: budget ? null : range };
  }
  const cmp = p.c === "budget" ? range : dataRange(p.c === "prior_year" ? priorYear(range) : priorPeriod(range));
  const actual = dataRange(range);
  const [a, b] = await Promise.all([
    loadColumnData(tenantId, actual, p.d, active, p.s),
    p.c === "budget" ? loadBudgetData(tenantId, range, placementMap) : loadColumnData(tenantId, cmp, p.d, active, p.s),
  ]);
  const base = { v: 1 as const, s: p.s, r: p.r, d: p.d, rev: p.rev, map: p.map };
  const inputs = [
    { label: "Actual", key: { ...base, ...actual, k: "actual" as const }, col: 0 },
    { label: p.c === "budget" ? "Budget" : p.c === "prior_year" ? "Prior year" : "Prior period", key: { ...base, ...cmp, k: "comparative" as const, c: p.c }, col: 1 },
  ];
  if (p.k === "variance") return { datas: [a, b], value: (v) => v[0] - v[1], ledgerRange: null, inputs };
  return {
    datas: [a, b],
    value: (v) => (v[1] === 0 ? null : Math.round(((v[0] - v[1]) / Math.abs(v[1])) * 10_000)), // basis points, as the engine
    ledgerRange: null,
    inputs,
  };
}

const findRow = (rows: RowDraft[], id: string) => rows.find((r) => r.id === id);

/** Is `rowId` a row this statement can have? A row that is zero in this column is left out of the build, so probe. */
function rowExists(type: StatementType, placements: Placement[], rowId: string, view: "management" | "statutory"): boolean {
  return [1, -1].some((sign) => {
    const probe: ColumnData = new Map(placements.map((pl) => [pl.accountId, { openingMinor: sign, periodMinor: sign, closingMinor: sign }]));
    return Boolean(findRow(buildRows(type, placements, [probe], ["probe"], { view }).rows, rowId));
  });
}

type Basis = "opening" | "period" | "closing";
const BASIS_FIELD: Record<Basis, keyof AcctVals> = { opening: "openingMinor", period: "periodMinor", closing: "closingMinor" };

/** Which ledger figure of the account the share is, and with which sign (P&L and CF rows use movements, BS and TB balances). */
function basisOf(type: StatementType, rowId: string, share: number, vals: AcctVals): { basis: Basis; sign: 1 | -1 } | null {
  const order: Basis[] =
    rowId === "bs.unclosed_earlier_profit" || rowId === "cf.opening_cash" ? ["opening", "closing", "period"]
      : type === "bs" || type === "tb" ? ["closing", "period", "opening"]
        : ["period", "closing", "opening"];
  for (const basis of order) {
    for (const sign of [1, -1] as const) if (sign * vals[BASIS_FIELD[basis]] === share) return { basis, sign };
  }
  return null;
}

type Share = { p: Placement; amountMinor: number };

type Rebuilt = {
  p: CellKeyPayload;
  model: CellModel;
  row: RowDraft | undefined;
  cellMinor: number | null;
  shares: Share[];
  placements: Placement[];
  active: boolean;
  rev: string;
};

async function rebuild(tenantId: string, p: CellKeyPayload): Promise<Rebuilt> {
  if (p.map !== MAPPING_VERSION) {
    throw new DrillError(409, "STALE_MAPPING", `This statement was built with mapping ${p.map}; the current mapping is ${MAPPING_VERSION}. Reload the statement.`);
  }
  const active = await isLedgerV2Reports(tenantId); // D13
  const [placementMap, rev] = await Promise.all([loadPlacements(tenantId), ledgerRevision(tenantId, active)]);
  const model = await cellModel(tenantId, p, placementMap, active);
  const placements = placementsWithUnknown(placementMap, model.datas);
  const ids = model.datas.map((_, i) => `c${i}`);
  const view = p.vw === "m" ? ("management" as const) : ("statutory" as const);
  const row = findRow(buildRows(p.s, placements, model.datas, ids, { view }).rows, p.r);
  if (!row && !rowExists(p.s, placements, p.r, view)) throw new DrillError(404, "ROW_NOT_FOUND", "That row is not on this statement.");

  const cellMinor = row ? model.value(row.values) : p.k === "variance_pct" ? null : 0;
  const shares: Share[] = [];
  if (p.k !== "variance_pct") {
    for (const pl of placements) {
      if (!model.datas.some((d) => d.has(pl.accountId))) continue;
      const own = findRow(buildRows(p.s, [pl], model.datas, ids, { view }).rows, p.r);
      const amount = own ? (model.value(own.values) as number) : 0;
      if (amount !== 0) shares.push({ p: pl, amountMinor: amount });
    }
  }
  return { p, model, row, cellMinor, shares, placements, active, rev };
}

function header(r: Rebuilt) {
  const { p } = r;
  return {
    statement: p.s,
    rowId: p.r,
    rowLabel: r.row?.label ?? null,
    rowKind: r.row?.kind ?? null,
    formula: r.row?.formula ?? null,
    column: { kind: p.k, from: p.from, to: p.to, dims: p.d, compare: p.c ?? null },
    cellAmountMinor: p.k === "variance_pct" ? null : r.cellMinor,
    cellAmount: rupees(r.cellMinor), // variance_pct: percent with two decimals, as on the statement
    stale: p.rev !== r.rev,
    stamp: { ledgerRevision: r.rev, keyRevision: p.rev, mappingVersion: MAPPING_VERSION, source: r.active ? "ledger_store" : "posted_journals" },
  };
}

/** Inputs of a formula row ("a formula row opens its inputs"), signed as in the formula. */
function formulaInputs(r: Rebuilt, rows: RowDraft[]) {
  const formula = r.row?.formula;
  if (!formula) return [];
  const out: Array<{ rowId: string; label: string; sign: 1 | -1; amountMinor: number; cellKey: string }> = [];
  for (const m of formula.matchAll(/([+-])?\s*(?:sum\()?\s*((?:pl|bs|cf|tb)\.[a-z0-9_.]+)/g)) {
    const id = m[2];
    const input = findRow(rows, id);
    out.push({
      rowId: id,
      label: input?.label ?? id,
      sign: m[1] === "-" ? -1 : 1,
      amountMinor: input ? (r.model.value(input.values) as number) : 0,
      cellKey: encodeCellKey({ ...r.p, r: id }),
    });
  }
  return out;
}

export async function drillCell(tenantId: string, cellKey: string, type: string | undefined, options: DrillOptions = {}) {
  const p = parseCellKey(cellKey, type);
  const level = options.level ?? "accounts";
  if (level !== "accounts" && level !== "lines") throw new DrillError(400, "INVALID_LEVEL", "level must be accounts or lines.");
  const r = await rebuild(tenantId, p);
  return level === "accounts" ? accountsLevel(r) : linesLevel(tenantId, r, options);
}

function accountsLevel(r: Rebuilt) {
  const ids = r.model.datas.map((_, i) => `c${i}`);
  const view = r.p.vw === "m" ? ("management" as const) : ("statutory" as const);
  const rows = buildRows(r.p.s, r.placements, r.model.datas, ids, { view }).rows;
  const base = { level: "accounts" as const, ...header(r) };
  const inputs = r.model.inputs?.map((i) => {
    const row = findRow(rows, r.p.r);
    const amountMinor = row ? row.values[i.col] : 0;
    return { label: i.label, kind: i.key.k, from: i.key.from, to: i.key.to, amountMinor, amount: rupees(amountMinor), cellKey: encodeCellKey(i.key) };
  });
  if (r.p.k === "variance_pct") {
    // A percentage is not a sum: it opens its two inputs, which drill like any other cell.
    return { ...base, total: null, totalMinor: null, matchesCell: true, groups: [], inputs, lines: [], nextCursor: null };
  }
  const groups = r.shares.map(({ p: pl, amountMinor }) => {
    const ledger = r.model.ledgerRange ? basisOf(r.p.s, r.p.r, amountMinor, r.model.datas[0].get(pl.accountId) as AcctVals) : null;
    return {
      accountId: pl.accountId,
      accountCode: pl.code || null,
      accountName: pl.name,
      classId: pl.classId,
      classBasis: pl.classBasis,
      amountMinor,
      amount: rupees(amountMinor),
      basis: ledger?.basis ?? (r.p.k === "comparative" ? "budget" : "derived"),
      sign: ledger?.sign ?? null,
      /** L2 is open for ledger cells only; budget and variance cells drill through their inputs. */
      linesAvailable: Boolean(ledger),
    };
  });
  const totalMinor = groups.reduce((s, g) => s + g.amountMinor, 0);
  return {
    ...base,
    total: rupees(totalMinor),
    totalMinor,
    matchesCell: totalMinor === r.cellMinor,
    groups,
    inputs: inputs ?? formulaInputs(r, rows),
    lines: [],
    nextCursor: null,
  };
}

// ───────────────────────── L2: ledger lines ─────────────────────────

type Cursor = { t: number; id: string; i: number };

function encodeCursor(c: Cursor) {
  return Buffer.from(JSON.stringify(c)).toString("base64url");
}

function decodeCursor(raw: string | undefined): Cursor | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (Number.isSafeInteger(c?.t) && isObjectIdString(c?.id) && Number.isSafeInteger(c?.i) && c.i >= 0) return c;
  } catch {
    /* fall through */
  }
  throw new DrillError(400, "INVALID_CURSOR", "cursor is not valid.");
}

type DateFilter = { $gte?: Date; $lt?: Date; $lte?: Date };

/**
 * `journal_lines` page filter. Served by the {tenantId, accountId, accountingDate, _id} index in index order, so a
 * page needs no in-memory sort; the cursor's tie-break on equal dates is a residual `$nor`, not an `$or` plan.
 */
type OriginFilter = { $nin: string[] } | undefined;
const originMatch = (origin: OriginFilter) => (origin ? { origin } : {});

export function ledgerLinesFilter(tenantId: string, accountId: string, dates: DateFilter, dims: Record<string, string | null>, cursor: Cursor | null, origin?: OriginFilter) {
  const accountingDate: Record<string, Date> = { ...dates };
  if (cursor) {
    const at = new Date(cursor.t);
    if (!accountingDate.$gte || at > accountingDate.$gte) accountingDate.$gte = at;
  }
  return {
    tenantId,
    accountId: new mongoose.Types.ObjectId(accountId),
    accountingDate,
    ...dimensionsFilter(dims),
    ...originMatch(origin),
    ...(cursor ? { $nor: [{ accountingDate: new Date(cursor.t), _id: { $lte: new mongoose.Types.ObjectId(cursor.id) } }] } : {}),
  };
}

const paise = (field: string) => ({ $round: [{ $multiply: [{ $ifNull: [field, 0] }, 100] }, 0] });

type LineOut = {
  journalId: string;
  journalNumber: string;
  lineIndex: number;
  date: string | null;
  accountingDate: Date;
  origin: string | null;
  voucherType: string | null;
  label: string;
  partyId: string | null;
  debitMinor: number;
  creditMinor: number;
  netMinor: number;
  sourceDocument: string | null;
  sourceId: string | null;
  journalHref: string;
};

const lineOut = (l: Omit<LineOut, "date" | "netMinor" | "journalHref">): LineOut => ({
  ...l,
  date: businessDate(l.accountingDate),
  netMinor: l.debitMinor - l.creditMinor,
  journalHref: `/api/finance/journals/${l.journalId}`,
});

const idOrNull = (v: unknown) => (v ? String(v) : null);

async function ledgerStoreLines(tenantId: string, accountId: string, dates: DateFilter, dims: Record<string, string | null>, cursor: Cursor | null, limit: number, origin?: OriginFilter) {
  const docs = await JournalLine.find(ledgerLinesFilter(tenantId, accountId, dates, dims, cursor, origin))
    .sort({ accountingDate: 1, _id: 1 })
    .limit(limit + 1)
    .lean<Array<Record<string, any>>>();
  const page = docs.slice(0, limit).map((d) => ({
    cursor: { t: new Date(d.accountingDate).getTime(), id: String(d._id), i: 0 },
    line: lineOut({
      journalId: String(d.journalId),
      journalNumber: d.journalNumber ?? "",
      lineIndex: d.lineIndex,
      accountingDate: d.accountingDate,
      origin: d.origin ?? null,
      voucherType: d.voucherType ?? null,
      label: d.label ?? "",
      partyId: idOrNull(d.partyId),
      debitMinor: d.debitMinor,
      creditMinor: d.creditMinor,
      sourceDocument: d.sourceDocument ?? null,
      sourceId: idOrNull(d.sourceId),
    }),
  }));
  return { page, more: docs.length > limit };
}

/** Posted journals' embedded lines, for tenants not cut over (D13). Embedded lines carry no dimensions. */
async function postedJournalLines(tenantId: string, accountId: string, dates: DateFilter, dims: Record<string, string | null>, cursor: Cursor | null, limit: number, origin?: OriginFilter) {
  if (Object.values(dims).some((v) => v !== null)) return { page: [], more: false };
  const acct = new mongoose.Types.ObjectId(accountId);
  const headerDate: Record<string, Date> = { ...dates };
  if (cursor && (!headerDate.$gte || new Date(cursor.t) > headerDate.$gte)) headerDate.$gte = new Date(cursor.t);
  const after = cursor
    ? [{ $match: { $or: [
        { "header.date": { $gt: new Date(cursor.t) } },
        { _id: { $gt: new mongoose.Types.ObjectId(cursor.id) } },
        { _id: new mongoose.Types.ObjectId(cursor.id), lineIndex: { $gt: cursor.i } },
      ] } }]
    : [];
  // shortcut: legacy tenants sort the account's matching journals in memory (no account+date index); cutting the tenant over (D13) removes this path.
  const docs = await JournalEntry.aggregate<Record<string, any>>([
    { $match: { tenantId, status: DOCUMENT_STATUS.POSTED, "lineIds.accountId": acct, "header.date": headerDate, ...originMatch(origin) } },
    { $sort: { "header.date": 1, _id: 1 } },
    { $unwind: { path: "$lineIds", includeArrayIndex: "lineIndex" } },
    { $match: { "lineIds.accountId": acct } },
    ...after,
    { $limit: limit + 1 },
    {
      $project: {
        journalNumber: "$header.name", date: "$header.date", origin: 1, voucherType: 1, lineIndex: 1,
        label: "$lineIds.label", partyId: "$lineIds.partnerId", sourceDocument: "$lineIds.sourceDocument", sourceId: "$lineIds.sourceId",
        debitMinor: paise("$lineIds.debit"), creditMinor: paise("$lineIds.credit"),
      },
    },
  ]);
  const page = docs.slice(0, limit).map((d) => ({
    cursor: { t: new Date(d.date).getTime(), id: String(d._id), i: d.lineIndex },
    line: lineOut({
      journalId: String(d._id),
      journalNumber: d.journalNumber ?? "",
      lineIndex: d.lineIndex,
      accountingDate: d.date,
      origin: d.origin ?? null,
      voucherType: d.voucherType ?? null,
      label: d.label ?? "",
      partyId: idOrNull(d.partyId),
      debitMinor: d.debitMinor,
      creditMinor: d.creditMinor,
      sourceDocument: d.sourceDocument ?? null,
      sourceId: idOrNull(d.sourceId),
    }),
  }));
  return { page, more: docs.length > limit };
}

type Totals = { openingMinor: number; debitMinor: number; creditMinor: number; lineCount: number };

/** Opening (before `from`) and in-range totals of the account, from the lines themselves. */
async function lineTotals(tenantId: string, accountId: string, bounds: { $gte: Date; $lte: Date }, dims: Record<string, string | null>, active: boolean, origin?: OriginFilter): Promise<Totals> {
  const acct = new mongoose.Types.ObjectId(accountId);
  const before = (date: string) => ({ $lt: [date, bounds.$gte] });
  const group = (date: string, debit: unknown, credit: unknown) => ({
    _id: null,
    openingMinor: { $sum: { $cond: [before(date), { $subtract: [debit, credit] }, 0] } },
    debitMinor: { $sum: { $cond: [before(date), 0, debit] } },
    creditMinor: { $sum: { $cond: [before(date), 0, credit] } },
    lineCount: { $sum: { $cond: [before(date), 0, 1] } },
  });
  let rows: Totals[];
  if (active) {
    rows = await JournalLine.aggregate<Totals>([
      { $match: { tenantId, accountId: acct, accountingDate: { $lte: bounds.$lte }, ...dimensionsFilter(dims), ...originMatch(origin) } },
      { $group: group("$accountingDate", "$debitMinor", "$creditMinor") },
    ]);
  } else if (Object.values(dims).some((v) => v !== null)) {
    rows = [];
  } else {
    rows = await JournalEntry.aggregate<Totals>([
      { $match: { tenantId, status: DOCUMENT_STATUS.POSTED, "lineIds.accountId": acct, "header.date": { $lte: bounds.$lte }, ...originMatch(origin) } },
      { $unwind: "$lineIds" },
      { $match: { "lineIds.accountId": acct } },
      { $project: { date: "$header.date", d: paise("$lineIds.debit"), c: paise("$lineIds.credit") } },
      { $group: group("$date", "$d", "$c") },
    ]);
  }
  return rows[0] ?? { openingMinor: 0, debitMinor: 0, creditMinor: 0, lineCount: 0 };
}

async function lineGroups(tenantId: string, accountId: string, dates: DateFilter, dims: Record<string, string | null>, active: boolean, by: DrillGroupBy, origin?: OriginFilter) {
  const acct = new mongoose.Types.ObjectId(accountId);
  const sums = (d: unknown, c: unknown) => ({ debitMinor: { $sum: d }, creditMinor: { $sum: c }, lineCount: { $sum: 1 } });
  const dayKey = (date: string) => ({ $dateToString: { format: "%Y-%m-%d", date, timezone: BUSINESS_TIMEZONE } });
  let rows: Array<{ _id: unknown; debitMinor: number; creditMinor: number; lineCount: number }>;
  if (active) {
    const key = by === "origin" ? "$origin" : by === "party" ? "$partyId" : dayKey("$accountingDate");
    rows = await JournalLine.aggregate([
      { $match: { tenantId, accountId: acct, accountingDate: dates, ...dimensionsFilter(dims), ...originMatch(origin) } },
      { $group: { _id: key, ...sums("$debitMinor", "$creditMinor") } },
      { $sort: { _id: 1 } },
    ]);
  } else if (Object.values(dims).some((v) => v !== null)) {
    rows = [];
  } else {
    const key = by === "origin" ? "$origin" : by === "party" ? "$lineIds.partnerId" : dayKey("$header.date");
    rows = await JournalEntry.aggregate([
      { $match: { tenantId, status: DOCUMENT_STATUS.POSTED, "lineIds.accountId": acct, "header.date": dates, ...originMatch(origin) } },
      { $unwind: "$lineIds" },
      { $match: { "lineIds.accountId": acct } },
      { $group: { _id: key, ...sums(paise("$lineIds.debit"), paise("$lineIds.credit")) } },
      { $sort: { _id: 1 } },
    ]);
  }
  return rows.map((g) => ({ key: g._id === null || g._id === undefined ? null : String(g._id), debitMinor: g.debitMinor, creditMinor: g.creditMinor, netMinor: g.debitMinor - g.creditMinor, lineCount: g.lineCount }));
}

async function linesLevel(tenantId: string, r: Rebuilt, options: DrillOptions) {
  if (!r.model.ledgerRange) {
    throw new DrillError(400, "NOT_LEDGER_CELL", "Budget and variance cells have no ledger lines; drill their actual or comparative inputs.");
  }
  if (!isObjectIdString(options.accountId)) throw new DrillError(400, "ACCOUNT_REQUIRED", "level=lines needs the accountId of an account in this cell.");
  const share = r.shares.find((s) => s.p.accountId === options.accountId);
  if (!share) throw new DrillError(404, "ACCOUNT_NOT_IN_CELL", "That account has no part in this cell.");
  const vals = r.model.datas[0].get(share.p.accountId) as AcctVals;
  const ledger = basisOf(r.p.s, r.p.r, share.amountMinor, vals);
  if (!ledger) throw new DrillError(422, "NOT_LEDGER_SHARE", "This account's part of the cell is not one of its ledger figures.");
  if (options.groupBy && !["origin", "party", "day"].includes(options.groupBy)) {
    throw new DrillError(400, "INVALID_GROUP_BY", "groupBy must be origin, party or day.");
  }
  const limit = pageLimit(options);
  const cursor = decodeCursor(options.cursor);

  const bounds = businessDayRange(r.model.ledgerRange.from, r.model.ledgerRange.to) as { $gte: Date; $lte: Date };
  // An opening share is everything before the column; period and closing shares list the column's own lines.
  const dates: DateFilter = ledger.basis === "opening" ? { $lt: bounds.$gte } : { $gte: bounds.$gte, $lte: bounds.$lte };
  const fetch = r.active ? ledgerStoreLines : postedJournalLines;
  const origin: OriginFilter = excludesYearEndClose(r.p.s) ? { $nin: YEAR_END_CLOSE_ORIGINS } : undefined; // ACC-15
  const [totals, { page, more }, groups] = await Promise.all([
    lineTotals(tenantId, share.p.accountId, bounds, r.p.d, r.active, origin),
    fetch(tenantId, share.p.accountId, dates, r.p.d, cursor, limit, origin),
    options.groupBy ? lineGroups(tenantId, share.p.accountId, dates, r.p.d, r.active, options.groupBy, origin) : Promise.resolve([]),
  ]);
  const netMinor = totals.debitMinor - totals.creditMinor;
  const closingMinor = totals.openingMinor + netMinor;
  const figure = ledger.basis === "opening" ? totals.openingMinor : ledger.basis === "period" ? netMinor : closingMinor;
  const totalMinor = ledger.sign * figure;
  return {
    level: "lines" as const,
    ...header(r),
    account: { accountId: share.p.accountId, accountCode: share.p.code || null, accountName: share.p.name, classId: share.p.classId },
    accountShareMinor: share.amountMinor,
    basis: ledger.basis,
    sign: ledger.sign,
    openingMinor: totals.openingMinor,
    debitMinor: totals.debitMinor,
    creditMinor: totals.creditMinor,
    netMinor,
    closingMinor,
    lineCount: ledger.basis === "opening" ? null : totals.lineCount,
    total: rupees(totalMinor),
    totalMinor,
    /** The lines (not the balances) add up to this account's share of the cell. */
    matchesCell: totalMinor === share.amountMinor,
    groupBy: options.groupBy ?? null,
    groups,
    lines: await withPartyNames(tenantId, page.map((x) => x.line)),
    nextCursor: more && page.length ? encodeCursor(page[page.length - 1].cursor) : null,
  };
}

function pageLimit(options: Pick<DrillOptions, "limit" | "exportRows">) {
  if (options.exportRows) return Math.min(DRILL_EXPORT_MAX, options.exportRows);
  return Math.max(1, Math.min(DRILL_PAGE_MAX, Math.trunc(Number(options.limit) || DRILL_PAGE_DEFAULT)));
}

/** Lines carry party ids; the screens and exports show names (customers, then vendors, in this tenant only). */
async function withPartyNames<T extends { partyId: string | null }>(tenantId: string, lines: T[]): Promise<Array<T & { partyName: string | null }>> {
  const ids = [...new Set(lines.map((l) => l.partyId).filter((id): id is string => isObjectIdString(id)))];
  const names = new Map<string, string>();
  if (ids.length) {
    const fields = "name displayName companyName";
    const [cs, vs] = await Promise.all([
      Customer.find({ tenantId, _id: { $in: ids } }, fields).lean<Array<Record<string, any>>>(),
      Vendor.find({ tenantId, _id: { $in: ids } }, fields).lean<Array<Record<string, any>>>(),
    ]);
    for (const p of [...vs, ...cs]) names.set(String(p._id), String(p.displayName || p.companyName || p.name || ""));
  }
  return lines.map((l) => ({ ...l, partyName: (l.partyId && names.get(l.partyId)) || null }));
}

// ───────────────────────── COA-07: account ledger ─────────────────────────

/**
 * COA-07 account page (§67.4): the account's opening before `from`, its lines from `from` to `to` (IST days) in
 * date order, and its closing. Same sources as L2 (ledger store for D13 tenants, posted journals otherwise).
 * Each line carries `balanceMinor`, the running balance after it, counted from `startBalanceMinor` (the opening on
 * the first page; the caller passes the last running balance back with the cursor for later pages).
 */
export async function accountLedger(
  tenantId: string,
  accountId: string,
  options: { from: string; to: string; cursor?: string; limit?: number; exportRows?: number; startBalanceMinor?: number },
) {
  if (!isObjectIdString(accountId)) throw new DrillError(404, "ACCOUNT_NOT_FOUND", "Account not found.");
  if (!isDay(options.from) || !isDay(options.to) || options.from > options.to) {
    throw new DrillError(400, "INVALID_RANGE", "from and to must be dates as YYYY-MM-DD, from not after to.");
  }
  const acct = await Account.findOne({ _id: accountId, tenantId }, "code accountCode name accountName accountClass isActive").lean<Record<string, any>>();
  if (!acct) throw new DrillError(404, "ACCOUNT_NOT_FOUND", "Account not found.");
  const active = await isLedgerV2Reports(tenantId); // D13
  const limit = pageLimit(options);
  const cursor = decodeCursor(options.cursor);
  const bounds = businessDayRange(options.from, options.to) as { $gte: Date; $lte: Date };
  const fetch = active ? ledgerStoreLines : postedJournalLines;
  const [totals, { page, more }] = await Promise.all([
    lineTotals(tenantId, accountId, bounds, {}, active),
    fetch(tenantId, accountId, { $gte: bounds.$gte, $lte: bounds.$lte }, {}, cursor, limit),
  ]);
  if (cursor && !Number.isSafeInteger(options.startBalanceMinor)) {
    throw new DrillError(400, "START_BALANCE_REQUIRED", "A later page needs startBalanceMinor, the running balance the previous page ended on.");
  }
  let running = cursor ? (options.startBalanceMinor as number) : totals.openingMinor;
  const lines = (await withPartyNames(tenantId, page.map((x) => x.line))).map((l) => {
    running += l.netMinor;
    return { ...l, balanceMinor: running };
  });
  return {
    account: { accountId, accountCode: String(acct.accountCode || acct.code || "") || null, accountName: String(acct.accountName || acct.name || ""), classId: acct.accountClass ?? null, isActive: acct.isActive !== false },
    from: options.from,
    to: options.to,
    source: active ? "ledger_store" : "posted_journals",
    openingMinor: totals.openingMinor,
    debitMinor: totals.debitMinor,
    creditMinor: totals.creditMinor,
    closingMinor: totals.openingMinor + totals.debitMinor - totals.creditMinor,
    lineCount: totals.lineCount,
    lines,
    nextCursor: more && page.length ? encodeCursor(page[page.length - 1].cursor) : null,
  };
}

// ───────────────────────── L3: journal ─────────────────────────

export async function getJournalView(tenantId: string, id: string) {
  if (!isObjectIdString(id)) throw new DrillError(404, "JOURNAL_NOT_FOUND", "Journal not found.");
  const entry = await JournalEntry.findOne({ _id: id, tenantId }).lean<Record<string, any>>();
  if (!entry) throw new DrillError(404, "JOURNAL_NOT_FOUND", "Journal not found.");
  const lines = Array.isArray(entry.lineIds) ? entry.lineIds : [];
  const accountIds = lines.map((l: any) => l.accountId).filter(Boolean);
  const accounts = await Account.find({ tenantId, _id: { $in: accountIds } }, "code accountCode name accountName").lean<Array<Record<string, any>>>();
  const byId = new Map(accounts.map((a) => [String(a._id), a]));
  const outLines = lines.map((l: any, lineIndex: number) => {
    const a = byId.get(String(l.accountId));
    return {
      lineIndex,
      accountId: idOrNull(l.accountId),
      accountCode: a ? String(a.accountCode || a.code || "") || null : null,
      accountName: a ? String(a.accountName || a.name || "") : null,
      label: l.label ?? "",
      partyId: idOrNull(l.partnerId),
      debitMinor: toMinor(l.debit ?? 0),
      creditMinor: toMinor(l.credit ?? 0),
      sourceDocument: l.sourceDocument ?? null,
      sourceId: idOrNull(l.sourceId),
    };
  });
  const debitMinor = outLines.reduce((s: number, l: { debitMinor: number }) => s + l.debitMinor, 0);
  const creditMinor = outLines.reduce((s: number, l: { creditMinor: number }) => s + l.creditMinor, 0);
  return {
    journalId: String(entry._id),
    journalNumber: entry.header?.name ?? "",
    date: businessDate(entry.header?.date),
    ref: entry.header?.ref ?? null,
    journalType: entry.header?.journalType ?? null,
    voucherType: entry.voucherType ?? null,
    status: entry.status ?? null,
    origin: entry.origin ?? null,
    guard: entry.guard ?? null,
    ruleFlags: entry.ruleFlags ?? [],
    approval: { approvalRequired: Boolean(entry.approvalRequired), ...(entry.approvalDetails ?? {}), validatedAt: entry.validatedAt ?? null, validatedBy: idOrNull(entry.validatedBy) },
    // shortcut: the trail is the journal's own create/update/post stamps; the ActivityLog trail joins with the Stage 5 audit work.
    audit: { createdBy: idOrNull(entry.createdBy), createdAt: entry.createdAt ?? null, updatedAt: entry.updatedAt ?? null, postedAt: entry.ledgerUpdatedAt ?? null },
    reversal: { isReversed: Boolean(entry.isReversed), reversalEntryId: idOrNull(entry.reversalEntryId), reversedEntryId: idOrNull(entry.reversedEntryId) },
    lines: outLines,
    debitMinor,
    creditMinor,
    balanced: debitMinor === creditMinor,
    source: await findSourceRef(tenantId, entry),
  };
}

// ───────────────────────── L4: source document ─────────────────────────

export const ORIGIN_TYPES = ["sales", "purchase", "payroll", "inventory", "expenses", "depreciation", "banking", "tax", "manual"] as const;

type SourceDef = {
  kind: string;
  model: mongoose.Model<any>;
  origins: string[];
  /** Fields on the source that point back at the journal, for journals whose lines carry no `sourceId`. */
  journalFields: string[];
  select: string;
  summarize: (d: Record<string, any>) => Promise<Record<string, unknown>>;
};

async function partyName(model: mongoose.Model<any>, tenantId: string, id: unknown): Promise<string | null> {
  if (!id || !mongoose.isValidObjectId(id)) return null;
  const p = await model.findOne({ _id: id, tenantId }, "name displayName companyName").lean<Record<string, any>>();
  return p ? String(p.displayName || p.companyName || p.name || "") || null : null;
}

const customer = async (tenantId: string, id: unknown) => (id ? { type: "customer", id: String(id), name: await partyName(Customer, tenantId, id) } : null);
const vendor = async (tenantId: string, id: unknown) => (id ? { type: "vendor", id: String(id), name: await partyName(Vendor, tenantId, id) } : null);

/** A bill's `partnerId` is a contact or a vendor record. */
const supplier = async (tenantId: string, id: unknown) => {
  const asVendor = await vendor(tenantId, id);
  return asVendor?.name ? asVendor : customer(tenantId, id);
};

const INVOICE_KINDS: Record<string, string> = { out_invoice: "invoice", out_refund: "credit_note", in_invoice: "vendor_bill", in_refund: "vendor_credit_note" };

function sourceDefs(tenantId: string): SourceDef[] {
  return [
    {
      kind: "sales_invoice", model: SalesInvoice, origins: ["sales"], journalFields: ["journalEntryIds"],
      select: "number invoiceDate status totalAmount customerId currencyId exchangeRate",
      summarize: async (d) => ({ number: d.number, date: businessDate(d.invoiceDate), status: d.status, amountMinor: inrMinor(d, d.totalAmount), counterparty: await customer(tenantId, d.customerId), href: `/sales/invoices/${d._id}` }),
    },
    {
      kind: "customer_payment", model: Payment, origins: ["sales", "purchase"], journalFields: ["journalEntryIds"],
      select: "paymentNumber paymentDate status amount customerId",
      summarize: async (d) => ({ number: d.paymentNumber, date: businessDate(d.paymentDate), status: d.status, amountMinor: toMinor(d.amount ?? 0), counterparty: await customer(tenantId, d.customerId), href: `/sales/payments/${d._id}` }),
    },
    {
      kind: "invoice", model: Invoice, origins: ["sales", "purchase"], journalFields: [],
      select: "name invoiceDate state moveType amountTotal currencyId exchangeRate partnerId vendorId",
      summarize: async (d) => ({
        kind: INVOICE_KINDS[d.moveType] ?? "invoice",
        number: d.name, date: businessDate(d.invoiceDate), status: d.state, amountMinor: inrMinor(d, d.amountTotal),
        counterparty: String(d.moveType).startsWith("in_") ? await supplier(tenantId, d.vendorId ?? d.partnerId) : await customer(tenantId, d.partnerId),
        href: String(d.moveType).startsWith("in_") ? `/finance/bills?id=${d._id}` : `/finance/invoices?id=${d._id}`,
      }),
    },
    {
      kind: "expense", model: Expense, origins: ["expenses"], journalFields: ["journalEntryId"],
      select: "description category expenseDate status total",
      summarize: async (d) => ({ number: `EXP/${String(d._id).slice(-6).toUpperCase()}`, description: d.description, category: d.category, date: businessDate(d.expenseDate), status: d.status, amountMinor: toMinor(d.total ?? 0), counterparty: null, href: `/finance/expenses?id=${d._id}` }),
    },
    {
      kind: "stock_move", model: StockMove, origins: ["inventory"], journalFields: ["accounting.journalEntryId"],
      select: "reference moveType scheduledDate status",
      summarize: async (d) => ({ number: d.reference, moveType: d.moveType, date: businessDate(d.scheduledDate), status: d.status ?? null, amountMinor: null, counterparty: null, href: `/inventory/stock-moves?id=${d._id}` }),
    },
    {
      // Payroll is confidential: only run totals leave here, never employee lines (they stay in the HR register).
      kind: "payroll_run", model: Payroll, origins: ["payroll"], journalFields: ["journalEntryId", "salaryExpenseJournalId", "disbursementJournalId"],
      select: "payrollCode payrollPeriod status totals lineItems._id",
      summarize: async (d) => ({
        number: d.payrollCode, period: d.payrollPeriod ? { month: d.payrollPeriod.month, year: d.payrollPeriod.year } : null,
        date: businessDate(d.payrollPeriod?.endDate), status: d.status,
        amountMinor: toMinor(d.totals?.totalNet ?? 0),
        totals: { grossMinor: toMinor(d.totals?.totalGross ?? 0), deductionsMinor: toMinor(d.totals?.totalDeductions ?? 0), netMinor: toMinor(d.totals?.totalNet ?? 0) },
        employeeCount: Array.isArray(d.lineItems) ? d.lineItems.length : 0,
        restricted: "Employee lines are in the access-restricted payroll register.",
        counterparty: null, href: `/hr/payroll?id=${d._id}`,
      }),
    },
  ];
}

/** Sources to try, the journal origin's own first: an ObjectId names one document, so trying the others is safe. */
function orderedDefs(tenantId: string, origin: string | null) {
  const defs = sourceDefs(tenantId);
  return [...defs.filter((d) => origin && d.origins.includes(origin)), ...defs.filter((d) => !origin || !d.origins.includes(origin))];
}

async function findSourceRef(tenantId: string, entry: Record<string, any>) {
  const origin = entry.origin ? String(entry.origin) : "manual";
  const href = (id: string) => ({ originType: origin, sourceId: id, href: `/api/finance/sources/${origin}/${id}` });
  const lineSource = (entry.lineIds ?? []).find((l: any) => l?.sourceId)?.sourceId;
  if (lineSource) return href(String(lineSource));
  if (entry.payrollRunId) return href(String(entry.payrollRunId));
  // shortcut: back-reference fields are not indexed, so this scans the tenant's documents of the origin's own models; index them if L3 gets slow.
  for (const def of orderedDefs(tenantId, origin).filter((d) => d.origins.includes(origin))) {
    for (const field of def.journalFields) {
      const hit = await def.model.findOne({ tenantId, [field]: entry._id }, "_id").lean<Record<string, any>>();
      if (hit) return href(String(hit._id));
    }
  }
  return null;
}

export async function getSourceView(tenantId: string, originType: string, id: string) {
  if (!(ORIGIN_TYPES as readonly string[]).includes(originType)) throw new DrillError(404, "UNKNOWN_ORIGIN", "Unknown origin type.");
  if (!isObjectIdString(id)) throw new DrillError(404, "SOURCE_NOT_FOUND", "Source document not found.");
  for (const def of orderedDefs(tenantId, originType)) {
    const doc = await def.model.findOne({ _id: id, tenantId }, def.select).lean<Record<string, any>>();
    if (doc) return { originType, sourceType: def.kind, sourceId: id, ...(await def.summarize(doc)) };
  }
  throw new DrillError(404, "SOURCE_NOT_FOUND", "Source document not found.");
}
