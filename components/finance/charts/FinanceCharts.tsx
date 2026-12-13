"use client";

/**
 * CH-06 (PRD §63.6): Finance home and analytics charts on the metrics layer. Every figure is a
 * registered ledger metric that equals its P&L / balance sheet / cash flow row; one batch request per screen.
 */
import { useMemo, useState } from "react";
import { AupulensChart, MetricKpi } from "@/components/charts/AupulensChart";
import { useMetrics, type MetricQuery } from "@/lib/analytics/metrics/useMetrics";
import { AGEING_BUCKETS, type Bucket, type CompareMode, type Grain } from "@/lib/analytics/metrics/contract";
import { fiscalYearStartDay } from "@/lib/accounting/statements/periods";
import { selectClass, today } from "@/components/finance/statements/shared";

const pad = (n: number) => String(n).padStart(2, "0");
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
/** First day of the month `back` months before the month of `day`. */
export function monthStart(day: string, back = 0) {
  const [y, m] = day.split("-").map(Number);
  const i = y * 12 + (m - 1) - back;
  return `${Math.floor(i / 12)}-${pad((i % 12) + 1)}-01`;
}
export function monthEnd(day: string) {
  const [y, m] = day.split("-").map(Number);
  return `${y}-${pad(m)}-${pad(lastDay(y, m))}`;
}

/** A revenue or expense bar opens the P&L for that bucket; its total income / total expenses row is the bar. */
export const plDrill = (b: Bucket) => `/finance/accounting/statements/pl?from=${b.start}&to=${b.end}`;
const bsDrill = (b: Bucket) => `/finance/accounting/statements/bs?from=${fiscalYearStartDay(b.end)}&to=${b.end}`;

const NO_POSTINGS = { label: "Create invoice", href: "/finance/invoices" };

/** Finance home: 4 KPIs for the current month vs the previous month, 13-month cash balance, revenue vs expenses with net. */
export function FinanceHomeCharts() {
  const t = today();
  const from = monthStart(t, 12);
  const to = monthEnd(t); // whole current month, so "vs previous month" compares whole months
  const queries = useMemo(
    (): MetricQuery[] =>
      (["fin.revenue", "fin.expense", "fin.net_income", "fin.cash_balance"] as const)
        .map((metric): MetricQuery => ({ metric, from, to, grain: "month", compare: "prev_period" }))
        .concat((["fin.current_ratio", "fin.quick_ratio"] as const).map((metric) => ({ metric, from: monthStart(t), to, grain: "month" as const, compare: "none" as const }))),
    [from, to, t],
  );
  const { data, loading, error, reload } = useMetrics(queries);
  const [rev, exp, net, cash, cr, qr] = data ?? [];

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <MetricKpi response={rev} loading={loading} />
        <MetricKpi response={exp} loading={loading} higherIsBetter={false} />
        <MetricKpi response={net} loading={loading} />
        <MetricKpi response={cash} loading={loading} />
      </div>
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2 items-start">
        <AupulensChart
          kind="bar_line"
          title="Revenue vs expenses"
          subtitle="Posted, by month (IST); net income as the line"
          data={rev && exp && net ? [rev, exp, net] : undefined}
          lineMetric="fin.net_income"
          drillTo={plDrill}
          loading={loading}
          error={error}
          onRetry={reload}
          emptyReason="No posted revenue or expenses in the last 13 months"
          emptyAction={NO_POSTINGS}
        />
        <AupulensChart
          kind="line"
          title="Cash balance"
          subtitle="Cash and cash equivalents at each month end"
          data={cash}
          drillTo={bsDrill}
          loading={loading}
          error={error}
          onRetry={reload}
          emptyReason="No cash or bank postings yet"
        />
      </div>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <MetricKpi response={cr} loading={loading} title="Current ratio (current assets ÷ current liabilities)" />
        <MetricKpi response={qr} loading={loading} title="Quick ratio (current assets less inventories ÷ current liabilities)" />
      </div>
    </div>
  );
}

/** Admin overview (§63.6 p.10): the same Revenue KPI and a 6-month line as Finance home, from fin.revenue. */
export function RevenueOverview() {
  const t = today();
  const queries = useMemo(
    (): MetricQuery[] => [
      { metric: "fin.revenue", from: monthStart(t), to: monthEnd(t), grain: "month", compare: "prev_period" },
      { metric: "fin.revenue", from: monthStart(t, 5), to: monthEnd(t), grain: "month", compare: "none" },
    ],
    [t],
  );
  const { data, loading, error, reload } = useMetrics(queries);
  const [kpi, line] = data ?? [];
  return (
    <div className="space-y-4">
      <MetricKpi response={kpi} loading={loading} />
      <AupulensChart kind="line" title="Revenue" subtitle="Posted, by month (IST), last 6 months" data={line} drillTo={plDrill} loading={loading} error={error} onRetry={reload} emptyReason="No posted revenue in the last 6 months" emptyAction={NO_POSTINGS} />
    </div>
  );
}

const AGEING_LIST = { ar: "/finance/receivables", ap: "/finance/payables" } as const;
/** CH-07: a bucket bar opens the receivables / payables list filtered to that bucket. */
export const ageingDrill = (side: "ar" | "ap") => (_b: Bucket, label?: string) => {
  const id = AGEING_BUCKETS.find((x) => x.label === label)?.id;
  return id ? `${AGEING_LIST[side]}?ageing=${id}` : AGEING_LIST[side];
};
const AGEING_TEXT = {
  ar: { metric: "fin.ar_ageing", title: "Receivables ageing", empty: "No unpaid customer invoices" },
  ap: { metric: "fin.ap_ageing", title: "Payables ageing", empty: "No unpaid posted bills" },
} as const;

/** CH-07: AR and/or AP ageing by due date as at today (one batch request); totals tie to the control accounts. */
export function AgeingCharts({ sides = ["ar", "ap"] }: { sides?: Array<"ar" | "ap"> }) {
  const t = today();
  const key = sides.join(",");
  const queries = useMemo(
    (): MetricQuery[] => key.split(",").map((s) => ({ metric: AGEING_TEXT[s as "ar" | "ap"].metric, from: t, to: t, grain: "day", compare: "none" })),
    [key, t],
  );
  const { data, loading, error, reload } = useMetrics(queries);
  return (
    <div className={sides.length > 1 ? "grid grid-cols-1 gap-6 xl:grid-cols-2 items-start" : undefined}>
      {sides.map((s, i) => (
        <AupulensChart
          key={s}
          kind="ageing_bar"
          title={AGEING_TEXT[s].title}
          subtitle="Unpaid amounts by days past due, as at today (IST); click a bar for its documents"
          data={data?.[i]}
          drillTo={ageingDrill(s)}
          loading={loading}
          error={error}
          onRetry={reload}
          emptyReason={AGEING_TEXT[s].empty}
        />
      ))}
    </div>
  );
}

type Period = "month" | "quarter" | "fy";
const PERIODS: Array<[Period, string, Grain]> = [
  ["month", "This month", "week"],
  ["quarter", "This quarter", "month"],
  ["fy", "This financial year", "month"],
];

function periodRange(p: Period, t: string) {
  if (p === "month") return { from: monthStart(t), to: monthEnd(t) };
  if (p === "fy") {
    const start = fiscalYearStartDay(t);
    return { from: start, to: `${Number(start.slice(0, 4)) + 1}-03-31` };
  }
  const m = Number(t.slice(5, 7));
  const qStartMonth = m >= 4 ? 4 + 3 * Math.floor((m - 4) / 3) : 1;
  const from = `${t.slice(0, 4)}-${pad(qStartMonth)}-01`;
  return { from, to: monthEnd(monthStart(from, -2)) };
}

/** Finance analytics: period picker and compare; revenue vs expenses (never stacked), expenses by account, cash waterfall, cash balance. */
export function FinanceAnalyticsCharts() {
  const t = today();
  const [period, setPeriod] = useState<Period>("quarter");
  const [compare, setCompare] = useState<CompareMode>("prev_year");
  const { from, to } = periodRange(period, t);
  const grain = PERIODS.find(([p]) => p === period)![2];
  const whole: Grain = period === "fy" ? "fy" : period === "quarter" ? "quarter" : "month";
  const queries = useMemo(
    () => [
      { metric: "fin.revenue" as const, from, to, grain, compare },
      { metric: "fin.expense" as const, from, to, grain, compare },
      { metric: "fin.net_income" as const, from, to, grain, compare },
      { metric: "fin.opex_by_account" as const, from, to, grain: whole, compare: "none" as const },
      { metric: "fin.cash_flow" as const, from, to, grain, compare: "none" as const },
      { metric: "fin.cash_balance" as const, from, to, grain, compare },
      // KPIs: the whole period as one bucket, so the compare is the whole prior period.
      ...(["fin.revenue", "fin.expense", "fin.net_income"] as const).map((metric) => ({ metric, from, to, grain: whole, compare })),
    ],
    [from, to, grain, whole, compare],
  );
  const { data, loading, error, reload } = useMetrics(queries);
  const [rev, exp, net, opex, cf, cash, kRev, kExp, kNet] = data ?? [];
  const common = { loading, error, onRetry: reload };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3 font-mono text-[13px]">
        <label className="flex items-center gap-2">
          Period
          <select id="analytics-period" name="period" className={selectClass} value={period} onChange={(e) => setPeriod(e.target.value as Period)}>
            {PERIODS.map(([p, label]) => <option key={p} value={p}>{label}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2">
          Compare with
          <select id="analytics-compare" name="compare" className={selectClass} value={compare} onChange={(e) => setCompare(e.target.value as CompareMode)}>
            <option value="none">Nothing</option>
            <option value="prev_period">Previous period</option>
            <option value="prev_year">Same period last year</option>
          </select>
        </label>
      </div>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <MetricKpi response={kRev} loading={loading} />
        <MetricKpi response={kExp} loading={loading} higherIsBetter={false} />
        <MetricKpi response={kNet} loading={loading} />
      </div>
      <AupulensChart
        kind="bar_line"
        title="Revenue vs expenses"
        subtitle="Grouped, not stacked: two flows; net income as the line"
        data={rev && exp && net ? [rev, exp, net] : undefined}
        lineMetric="fin.net_income"
        showCompare={compare !== "none"}
        drillTo={plDrill}
        height={420}
        emptyReason="No posted revenue or expenses in this period"
        emptyAction={NO_POSTINGS}
        {...common}
      />
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2 items-start">
        <AupulensChart kind="bar" title="Expenses by account" subtitle="Top 8 accounts and Other; total = P&L total expenses" data={opex} emptyReason="No posted expenses in this period" {...common} />
        <AupulensChart kind="waterfall" title="Cash bridge" subtitle="Opening → operating → investing → financing → closing" data={cf} emptyReason="No cash movements in this period" {...common} />
      </div>
      <AupulensChart kind="line" title="Cash balance" subtitle="Cash and cash equivalents at each period end" data={cash} showCompare={compare !== "none"} drillTo={bsDrill} emptyReason="No cash or bank postings yet" {...common} />
    </div>
  );
}

