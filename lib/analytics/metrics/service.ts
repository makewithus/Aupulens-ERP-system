/**
 * CH-01 (PRD §63.3, §63.7): the metrics service. Server only.
 *
 * One aggregation reads every posted movement up to the last day asked for, keyed by account and IST
 * business day (`journal_lines` for tenants cut over by D13, posted `JournalEntry` lines otherwise, the
 * same split `getAccountBalances` makes). Each bucket's account data is then fed to the statement
 * engine's own `buildRows`, so a metric value IS the P&L / balance sheet / cash flow row for that
 * period, to the paisa. The P&L and cash flow leave the year-end closing journal out (ACC-15), as the
 * engine does. Database work per call, however many series: this aggregation, the ledger revision,
 * the D13 flag and the account placements.
 */
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import { isLedgerV2Reports } from "@/lib/accounting/ledgerCutover";
import {
  YEAR_END_CLOSE_ORIGINS,
  buildRows,
  ledgerRevision,
  placementsWithUnknown,
  type AcctVals,
  type ColumnData,
  type StatementType,
} from "@/lib/accounting/statements/engine";
import { loadPlacements, type Placement } from "@/lib/accounting/statements/placement";
import { fiscalYearStartDay, type DayRange } from "@/lib/accounting/statements/periods";
import { BUSINESS_TIMEZONE, businessDayRange } from "@/lib/accounting/reportDate";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { METRICS, type MetricId } from "./registry";
import { ageOpenItems, todayIst, type AgeingSide } from "./ageing";
import { OPERATIONAL, type DayRow, type OpCtx, type Reconcile } from "./operational";
import {
  AGEING_BUCKETS,
  MAX_BREAKDOWN_MEMBERS,
  OTHER_MEMBER,
  compareRange,
  fitGrain,
  makeBuckets,
  type Bucket,
  type ChartSeriesResponse,
  type SeriesQuery,
} from "./contract";

export class MetricRequestError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

type Movement = { _id: { a: unknown; d: string | null; ye: boolean }; net: number };

const dayOf = (date: unknown) => ({ $dateToString: { format: "%Y-%m-%d", date, timezone: BUSINESS_TIMEZONE } });
const isYearEndClose = { $in: [{ $ifNull: ["$origin", ""] }, YEAR_END_CLOSE_ORIGINS] };
const paise = (field: string) => ({ $round: [{ $multiply: [{ $ifNull: [field, 0] }, 100] }, 0] });
/** Days before `split` are summed into one opening row per account (`d: null`). */
const groupStage = (split: string) => ({
  $group: { _id: { a: "$a", d: { $cond: [{ $lt: ["$d", split] }, null, "$d"] }, ye: "$ye" }, net: { $sum: "$net" } },
});

async function loadMovements(tenantId: string, split: string, to: string, ledgerStoreActive: boolean): Promise<Movement[]> {
  const end = (businessDayRange(to, to) as Record<string, Date>).$lte;
  if (ledgerStoreActive) {
    return JournalLine.aggregate<Movement>([
      { $match: { tenantId, accountingDate: { $lte: end } } },
      { $project: { a: "$accountId", d: dayOf("$accountingDate"), ye: isYearEndClose, net: "$netMinor" } },
      groupStage(split),
    ]);
  }
  // Same selection and per-line paise rounding as getAccountBalances' posted-journal fallback.
  return JournalEntry.aggregate<Movement>([
    { $match: { tenantId, status: DOCUMENT_STATUS.POSTED, "lineIds.accountId": { $ne: null }, "header.date": { $lte: end } } },
    { $unwind: "$lineIds" },
    { $match: { "lineIds.accountId": { $ne: null } } },
    {
      $project: {
        a: "$lineIds.accountId",
        d: dayOf({ $ifNull: ["$header.date", "$createdAt"] }),
        ye: isYearEndClose,
        net: { $subtract: [paise("$lineIds.debit"), paise("$lineIds.credit")] },
      },
    },
    groupStage(split),
  ]);
}

/** Running per-account sums over IST days, so any range's opening / period / closing is two lookups. */
class DailyLedger {
  private accounts = new Map<string, { base: number; days: string[]; cum: number[] }>();

  constructor(rows: Movement[], includeYearEnd: boolean) {
    const byAcct = new Map<string, { base: number; perDay: Map<string, number> }>();
    for (const r of rows) {
      if (r._id.ye && !includeYearEnd) continue;
      const id = String(r._id.a);
      const a = byAcct.get(id) ?? { base: 0, perDay: new Map() };
      if (r._id.d === null) a.base += r.net;
      else a.perDay.set(r._id.d, (a.perDay.get(r._id.d) ?? 0) + r.net);
      byAcct.set(id, a);
    }
    for (const [id, a] of byAcct) {
      const days = [...a.perDay.keys()].sort();
      let run = a.base;
      this.accounts.set(id, { base: a.base, days, cum: days.map((d) => (run += a.perDay.get(d) as number)) });
    }
  }

  /** Balance of the account from all history before `day` (exclusive) or through it (inclusive). */
  private upTo(acc: { base: number; days: string[]; cum: number[] }, day: string, inclusive: boolean): number {
    let lo = 0;
    let hi = acc.days.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (inclusive ? acc.days[mid] <= day : acc.days[mid] < day) lo = mid + 1;
      else hi = mid;
    }
    return lo === 0 ? acc.base : acc.cum[lo - 1];
  }

  column(r: DayRange): ColumnData {
    const out: ColumnData = new Map();
    for (const [id, acc] of this.accounts) {
      const openingMinor = this.upTo(acc, r.from, false);
      const closingMinor = this.upTo(acc, r.to, true);
      if (openingMinor || closingMinor) out.set(id, { openingMinor, periodMinor: closingMinor - openingMinor, closingMinor } satisfies AcctVals);
    }
    return out;
  }
}

const STATEMENT_OF: Partial<Record<MetricId, StatementType>> = {
  "fin.revenue": "pl", "fin.expense": "pl", "fin.net_income": "pl", "fin.opex_by_account": "pl",
  "fin.cash_balance": "bs", "fin.current_ratio": "bs", "fin.quick_ratio": "bs",
  "fin.cash_flow": "cf",
};

const AGEING_OF: Partial<Record<MetricId, AgeingSide>> = { "fin.ar_ageing": "ar", "fin.ap_ageing": "ap" };
const CONTROL_CLASS: Record<AgeingSide, string> = { ar: "trade_receivable", ap: "trade_payable" };

const toRupees = (minor: number) => minor / 100;
const ratio = (num: number, den: number) => (den === 0 ? null : Math.round((num / den) * 10_000) / 10_000);

type Ctx = { placementMap: Map<string, Placement>; withYearEnd: DailyLedger; tradingOnly: DailyLedger };

/** Rows of `type` over the given periods (a balance sheet column is as at its end, from that FY's start, as in the engine). */
function statementRows(ctx: Ctx, type: StatementType, ranges: DayRange[]) {
  const ledger = type === "bs" ? ctx.withYearEnd : ctx.tradingOnly;
  const data = ranges.map((r) => ledger.column(type === "bs" ? { from: fiscalYearStartDay(r.to), to: r.to } : r));
  const placements = placementsWithUnknown(new Map(ctx.placementMap), data);
  const built = buildRows(type, placements, data, ranges.map((_, i) => `c${i}`));
  const zeros = ranges.map(() => 0);
  const byId = new Map(built.rows.map((r) => [r.id, r.values]));
  return { rows: built.rows, data, validations: built.validations, row: (id: string) => byId.get(id) ?? zeros };
}

/** Values per column (minor units, or null) for a metric, plus breakdown members per column. */
function metricColumns(id: MetricId, s: ReturnType<typeof statementRows>): { values: Array<number | null>; members?: Array<{ label: string; values: number[] }> } {
  switch (id) {
    case "fin.revenue": return { values: s.row("pl.total_income") };
    case "fin.expense": return { values: s.row("pl.total_expenses") };
    case "fin.net_income": return { values: s.row("pl.profit_for_the_period") };
    case "fin.cash_balance": return { values: s.row("bs.line.cash_and_cash_equivalents") };
    case "fin.cash_flow": return { values: s.row("cf.net_change") };
    case "fin.current_ratio": {
      const ca = s.row("bs.group.current_assets.total");
      const cl = s.row("bs.group.current_liabilities.total");
      return { values: ca.map((x, i) => ratio(x, cl[i])) };
    }
    case "fin.quick_ratio": {
      const ca = s.row("bs.group.current_assets.total");
      const inv = s.row("bs.line.inventories");
      const cl = s.row("bs.group.current_liabilities.total");
      return { values: ca.map((x, i) => ratio(x - inv[i], cl[i])) };
    }
    case "fin.opex_by_account": {
      const start = s.rows.findIndex((r) => r.id === "pl.expenses");
      const end = s.rows.findIndex((r) => r.id === "pl.total_expenses");
      const accounts = s.rows.slice(start + 1, end).filter((r) => r.kind === "account");
      return { values: s.row("pl.total_expenses"), members: accounts.map((r) => ({ label: r.label, values: r.values })) };
    }
    default:
      throw new MetricRequestError("METRIC_NOT_BUILT", `${id} is not built yet.`, 501);
  }
}

const CF_PARTS: Array<[string, string]> = [
  ["opening", "cf.opening_cash"], ["operating", "cf.net_operating"], ["investing", "cf.net_investing"], ["financing", "cf.net_financing"], ["closing", "cf.closing_cash"],
];

/**
 * CH-07 ageing: one bucket as at today, its members the fixed ageing buckets. Reconciles to the closing
 * balance of the control accounts (class trade_receivable / trade_payable, gross of any ECL allowance)
 * read from the same ledger movements (AC-CH-07a).
 */
function ageingSeries(ctx: Ctx, q: SeriesQuery, items: Awaited<ReturnType<typeof ageOpenItems>>, ledgerSeq: number, source: "ledger_store" | "posted_journals"): ChartSeriesResponse {
  const side = AGEING_OF[q.metric] as AgeingSide;
  const def = METRICS[q.metric];
  let controlMinor = 0;
  for (const [id, v] of ctx.withYearEnd.column({ from: items.today, to: items.today })) {
    if (ctx.placementMap.get(id)?.classId === CONTROL_CLASS[side]) controlMinor += v.closingMinor;
  }
  if (side === "ap") controlMinor = -controlMinor; // credit balance
  const diff = items.totalMinor - controlMinor;
  return {
    metric: q.metric,
    label: def.label,
    unit: "INR",
    currency: "INR",
    grain: q.grain,
    timeZone: BUSINESS_TIMEZONE,
    buckets: [{
      start: items.today,
      end: items.today,
      value: toRupees(items.totalMinor),
      series: Object.fromEntries(AGEING_BUCKETS.map((b) => [b.label, toRupees(items.buckets[b.id])])),
    }],
    total: toRupees(items.totalMinor),
    stamp: {
      ledgerSeq,
      computedAt: new Date().toISOString(),
      source,
      reconciles: { report: "bs", line: def.reconcilesTo?.line ?? "", value: toRupees(controlMinor), diff: toRupees(diff) },
    },
    state: diff !== 0 ? "partial" : items.totalMinor !== 0 ? "ok" : "empty",
  };
}

/** Bucket values from day rows: a sum over the bucket, a rate (Σn / Σden), or a closing balance (rows up to its end). */
function rowValue(rs: DayRow[], basis: string, r: DayRange, key?: string): number | null {
  let n = 0;
  let den = 0;
  for (const x of rs) {
    if (key !== undefined && x.k !== key) continue;
    if (x.d > r.to || (basis !== "closing_balance" && x.d < r.from)) continue;
    n += x.n;
    den += x.den ?? 0;
  }
  return basis === "ratio" ? (den === 0 ? null : n / den) : n;
}

/** CH-08 / CH-09: a metric built from operational / subledger day rows (operational.ts). */
function operationalSeries(q: SeriesQuery, rs: DayRow[], rec: Reconcile | undefined, ledgerSeq: number, source: "ledger_store" | "posted_journals"): ChartSeriesResponse {
  const def = METRICS[q.metric];
  const grain = fitGrain(q.from, q.to, q.grain);
  const buckets = makeBuckets(q.from, q.to, grain);
  const whole: DayRange = { from: q.from, to: q.to };
  const money = def.unit === "INR";
  // Rates are shares (×100 for percent, rounded to 0.01); money is minor units.
  const out = (v: number | null) => (v === null ? null : money ? toRupees(v) : def.unit === "percent" ? Math.round(v * 10_000) / 100 : v);
  const keys = [...new Set(rs.map((x) => x.k).filter((k): k is string => k !== undefined))];
  const bucketsOut: Bucket[] = buckets.map((b) => {
    const bucket: Bucket = { start: b.from, end: b.to, value: out(rowValue(rs, def.basis, b)) };
    const c = compareRange(b, q.compare);
    if (c) Object.assign(bucket, { compare: out(rowValue(rs, def.basis, c)), compareStart: c.from, compareEnd: c.to });
    if (keys.length) bucket.series = Object.fromEntries(keys.map((k) => [k, out(rowValue(rs, def.basis, b, k))]));
    return bucket;
  });
  const totalRaw = rowValue(rs, def.basis, def.basis === "closing_balance" ? { from: q.to, to: q.to } : whole);
  const reconciles = rec && totalRaw !== null
    ? { report: rec.report, line: rec.line, value: toRupees(rec.valueMinor), diff: toRupees(totalRaw - rec.valueMinor) }
    : undefined;
  const anyValue = bucketsOut.some((b) => (b.value ?? 0) !== 0 || (b.compare ?? 0) !== 0);
  return {
    metric: q.metric,
    label: def.label,
    unit: def.unit,
    ...(money ? { currency: "INR" as const } : {}),
    grain,
    timeZone: BUSINESS_TIMEZONE,
    buckets: bucketsOut,
    total: out(totalRaw),
    stamp: { ledgerSeq, computedAt: new Date().toISOString(), source, ...(reconciles ? { reconciles } : {}) },
    state: reconciles && reconciles.diff !== 0 ? "partial" : anyValue ? "ok" : "empty",
  };
}

function oneSeries(ctx: Ctx, q: SeriesQuery, ledgerSeq: number, source: "ledger_store" | "posted_journals"): ChartSeriesResponse {
  const def = METRICS[q.metric];
  const type = STATEMENT_OF[q.metric] as StatementType;
  const grain = fitGrain(q.from, q.to, q.grain);
  const buckets = makeBuckets(q.from, q.to, grain);
  const cmp = buckets.map((b) => compareRange(b, q.compare));
  const whole: DayRange = { from: q.from, to: q.to };
  // Columns: buckets, then compare buckets, then the whole range (the reconciliation column).
  const ranges = [...buckets, ...cmp.filter((c): c is DayRange => c !== null), whole];
  const s = statementRows(ctx, type, ranges);
  const { values, members } = metricColumns(q.metric, s);
  const n = buckets.length;
  const wholeIdx = ranges.length - 1;
  const money = def.unit === "INR";
  const out = (v: number | null) => (v === null ? null : money ? toRupees(v) : v);

  // Breakdown: the largest members by size over the whole range; the rest folds into "Other".
  let shown: Array<{ label: string; values: number[] }> = [];
  if (members) {
    const sorted = [...members].sort((a, b) => Math.abs(b.values[wholeIdx]) - Math.abs(a.values[wholeIdx]) || a.label.localeCompare(b.label));
    shown = sorted.slice(0, MAX_BREAKDOWN_MEMBERS);
    const rest = sorted.slice(MAX_BREAKDOWN_MEMBERS);
    if (rest.length) shown.push({ label: OTHER_MEMBER, values: ranges.map((_, i) => rest.reduce((acc, m) => acc + m.values[i], 0)) });
  }

  let ci = n;
  const out_buckets: Bucket[] = buckets.map((b, i) => {
    const bucket: Bucket = { start: b.from, end: b.to, value: out(values[i]) };
    const c = cmp[i];
    if (c) Object.assign(bucket, { compare: out(values[ci++]), compareStart: c.from, compareEnd: c.to });
    if (shown.length) bucket.series = Object.fromEntries(shown.map((m) => [m.label, out(m.values[i])]));
    if (q.metric === "fin.cash_flow") bucket.series = Object.fromEntries(CF_PARTS.map(([k, row]) => [k, out(s.row(row)[i])]));
    return bucket;
  });

  // total: sum for period_sum, last bucket for closing_balance and ratios (both are "as at to").
  const bucketVals = values.slice(0, n);
  const totalMinor = def.basis === "period_sum"
    ? (bucketVals as number[]).reduce((a, x) => a + x, 0)
    : bucketVals[n - 1];

  // shortcut: reconciles against the engine's row for the whole range built from the same movement read
  // (catches bucketing, zero-fill and day-edge errors); an independent re-read through getAccountBalances
  // is what the CH-01 DB test proves. Upgrade to a live recompute if a books-health alert needs it (§63.4.4).
  const reconciles = def.reconcilesTo && totalMinor !== null && values[wholeIdx] !== null
    ? { report: def.reconcilesTo.report, line: def.reconcilesTo.line, value: toRupees(values[wholeIdx] as number), diff: toRupees((totalMinor as number) - (values[wholeIdx] as number)) }
    : undefined;

  const unmapped = s.validations.find((v) => v.code === "UNMAPPED_ACCOUNT");
  const excluded = unmapped?.accountIds?.length
    ? [{
        reason: "unmapped_account" as const,
        count: unmapped.accountIds.length,
        amount: toRupees(unmapped.accountIds.reduce((acc, id) => {
          const v = s.data[wholeIdx].get(id);
          return acc + Math.abs((type === "bs" ? v?.closingMinor : v?.periodMinor) ?? 0);
        }, 0)),
      }]
    : undefined;

  const anyValue = out_buckets.some((b) => (b.value ?? 0) !== 0 || (b.compare ?? 0) !== 0);
  return {
    metric: q.metric,
    label: def.label,
    unit: def.unit,
    ...(money ? { currency: "INR" as const } : {}),
    grain,
    timeZone: BUSINESS_TIMEZONE,
    buckets: out_buckets,
    total: out(totalMinor),
    stamp: {
      ledgerSeq,
      computedAt: new Date().toISOString(),
      source,
      statementLine: def.statementLine,
      ...(reconciles ? { reconciles } : {}),
      ...(excluded ? { excluded } : {}),
    },
    state: excluded || (reconciles && reconciles.diff !== 0) ? "partial" : anyValue ? "ok" : "empty",
  };
}

/** One or more series for one tenant, from one read of the ledger. Callers check RBAC first. */
export async function computeSeries(tenantId: string, queries: SeriesQuery[]): Promise<ChartSeriesResponse[]> {
  for (const q of queries) {
    const def = METRICS[q.metric];
    if (def.status !== "built" || !(STATEMENT_OF[q.metric] || AGEING_OF[q.metric] || OPERATIONAL[q.metric])) {
      throw new MetricRequestError("METRIC_NOT_BUILT", `${q.metric} is not built yet (${def.ticket ?? "later ticket"}).`, 501);
    }
  }
  // Ageing reads today's open items (amountResidual has no history), so it is only "as at today".
  const today = todayIst();
  for (const q of queries) {
    if (AGEING_OF[q.metric] && (q.to < today || q.compare !== "none")) {
      throw new MetricRequestError("AGEING_AS_AT_TODAY", `${q.metric} is as at today: \`to\` must not be before ${today} and compare must be none.`);
    }
  }
  const starts: string[] = [];
  for (const q of queries) {
    for (const b of makeBuckets(q.from, q.to, fitGrain(q.from, q.to, q.grain))) {
      starts.push(b.from);
      const c = compareRange(b, q.compare);
      if (c) starts.push(c.from);
    }
  }
  const split = fiscalYearStartDay(starts.sort()[0]);
  const last = queries.map((q) => q.to).sort().at(-1) as string;

  const ledgerStoreActive = await isLedgerV2Reports(tenantId); // D13: one answer for the whole call
  const sides = [...new Set(queries.map((q) => AGEING_OF[q.metric]).filter((s): s is AgeingSide => Boolean(s)))];
  const [placementMap, rev, movements, aged] = await Promise.all([
    loadPlacements(tenantId),
    ledgerRevision(tenantId, ledgerStoreActive),
    loadMovements(tenantId, split, last, ledgerStoreActive),
    Promise.all(sides.map(async (s) => [s, await ageOpenItems(tenantId, s, today)] as const)).then((e) => new Map(e)),
  ]);
  // Operational metrics: one load per metric id (rows up to the last day asked for), reconciliations per query.
  const opCtx: OpCtx = { tenantId, to: last, ledgerStoreActive, placementMap };
  const opIds = [...new Set(queries.map((q) => q.metric).filter((m) => OPERATIONAL[m]))];
  const opRows = new Map(await Promise.all(opIds.map(async (m) => {
    const op = OPERATIONAL[m]!;
    if (!op.ledgerAccounts) return [m, op.load ? await op.load(opCtx) : []] as const;
    // Account balance metrics (WIP) read the same movements as the statements; pre-split history is one opening row.
    const rs: DayRow[] = [];
    for (const r of movements) {
      const p = placementMap.get(String(r._id.a));
      if (p && op.ledgerAccounts.match(p)) rs.push({ d: r._id.d ?? "0000-00-00", n: r.net });
    }
    return [m, rs] as const;
  })));
  const ctx: Ctx = { placementMap, withYearEnd: new DailyLedger(movements, true), tradingOnly: new DailyLedger(movements, false) };
  const opRec = await Promise.all(queries.map(async (q): Promise<Reconcile | undefined> => {
    const op = OPERATIONAL[q.metric];
    if (op?.controlClass) {
      // Closing balance of the control accounts (debit-positive) at the range end, from the same ledger read.
      let valueMinor = 0;
      for (const [id, v] of ctx.withYearEnd.column({ from: q.to, to: q.to })) {
        if (placementMap.get(id)?.classId === op.controlClass.classId) valueMinor += v.closingMinor;
      }
      return { report: "bs", line: op.controlClass.line, valueMinor };
    }
    if (op?.ledgerAccounts) {
      let valueMinor = 0;
      for (const [id, v] of ctx.withYearEnd.column({ from: q.to, to: q.to })) {
        const p = placementMap.get(id);
        if (p && op.ledgerAccounts.match(p)) valueMinor += v.closingMinor;
      }
      return { report: "bs", line: op.ledgerAccounts.line, valueMinor };
    }
    if (op?.flowClass) {
      // P&L movement (debit-positive) of the class's accounts over the range, year-end close left out as on the P&L.
      let valueMinor = 0;
      for (const [id, v] of ctx.tradingOnly.column({ from: q.from, to: q.to })) {
        if (placementMap.get(id)?.classId === op.flowClass.classId) valueMinor += v.periodMinor;
      }
      return { report: "pl", line: op.flowClass.line, valueMinor };
    }
    return op?.reconcile?.(opCtx, { from: q.from, to: q.to });
  }));
  const ledgerSeq = Number(rev.split(":")[1]) || 0;
  const source = ledgerStoreActive ? "ledger_store" : "posted_journals";
  return queries.map((q, i) => {
    const side = AGEING_OF[q.metric];
    if (side) return ageingSeries(ctx, q, aged.get(side)!, ledgerSeq, source);
    if (OPERATIONAL[q.metric]) return operationalSeries(q, opRows.get(q.metric)!, opRec[i], ledgerSeq, source);
    return oneSeries(ctx, q, ledgerSeq, source);
  });
}
