"use client";

/**
 * CH-05 (PRD §63.5): the one chart component. It draws ChartSeriesResponse data from the metrics API
 * (never raw rows): five states (loading, empty, error, partial, ok), CSS-variable colours for both
 * themes (no theme store, no gradients), "View data" table, keyboard (arrows move, Enter drills),
 * role="img" with an aria-label stating title, period and total, and en-IN lakh/crore formatting.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import {
  Bar,
  CartesianGrid,
  Cell,
  ComposedChart,
  Legend,
  Line,
  Pie,
  PieChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import Link from "next/link";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { formatMetricValue, NO_VALUE, percentChange } from "@/lib/format/money";
import { formatBucketLabel, formatBucketRange } from "@/lib/format/date";
import { OTHER_MEMBER, type Bucket, type ChartSeriesResponse } from "@/lib/analytics/metrics/contract";

export type ChartKind = "line" | "area" | "bar" | "grouped_bar" | "stacked_bar" | "bar_line" | "donut" | "ageing_bar" | "waterfall";

/** Series colours in the fixed §63.5 order: purple, blue, green, yellow, red (globals.css sets both themes). */
export const SERIES_COLORS = ["var(--chart-5)", "var(--chart-4)", "var(--chart-1)", "var(--chart-2)", "var(--chart-3)"];
export const COMPARE_COLOR = "#757575";
const GRID = "var(--border)";
const TEXT = "var(--muted-foreground)";
const MAX_DONUT_SLICES = 6;
const NARROW = 480;

export interface AupulensChartProps {
  data?: ChartSeriesResponse | ChartSeriesResponse[];
  kind: ChartKind;
  height?: 240 | 320 | 420;
  title: string;
  subtitle?: string;
  drillTo?: (bucket: Bucket, seriesKey?: string) => string;
  showCompare?: boolean;
  /** Open the "View data" table at first; the toggle is always there. */
  showTable?: boolean;
  /** bar_line: the metric drawn as the line (the others are bars). */
  lineMetric?: string;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  /** Empty state: why there is nothing, and the action that creates data. */
  emptyReason?: string;
  emptyAction?: { label: string; href: string };
}

type Key = { key: string; name: string; color: string; asLine?: boolean; compare?: boolean };
type Row = Record<string, number | string | null> & { label: string; start: string; end: string };

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([e]) => setWidth(e.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, width };
}

/** §63.5: stacking is only for parts of one whole: the breakdown members of a single metric. */
export function assertStackable(list: ChartSeriesResponse[]) {
  const parts = list.length === 1 && list[0].buckets.some((b) => b.series && Object.keys(b.series).length > 0);
  if (!parts && process.env.NODE_ENV !== "production") {
    throw new Error("stacked_bar needs one metric's breakdown members (parts of one total); use grouped_bar or bar_line for separate series.");
  }
  return parts;
}

/**
 * §63.5 / AC-CH-12b: a donut's slices are shares of one total, so every series in it must have the same unit
 * (one metric's members, or metrics of one unit). Summing ₹ with counts (CHD-13) throws in development.
 */
export function assertDonut(list: ChartSeriesResponse[]) {
  const units = new Set(list.map((r) => r.unit));
  const ok = units.size <= 1;
  if (!ok && process.env.NODE_ENV !== "production") {
    throw new Error(`donut slices must share one unit; got ${[...units].join(", ")}. Draw separate charts.`);
  }
  return ok;
}

/** Rows (one per bucket) and the series keys to draw. */
export function chartRows(list: ChartSeriesResponse[], showCompare: boolean, lineMetric?: string): { rows: Row[]; keys: Key[] } {
  if (!list.length) return { rows: [], keys: [] };
  const first = list[0];
  const breakdown = list.length === 1 && first.metric !== "fin.cash_flow" && first.buckets.some((b) => b.series);
  const keys: Key[] = breakdown
    ? [...new Set(first.buckets.flatMap((b) => Object.keys(b.series ?? {})))].map((k, i) => ({ key: k, name: k, color: SERIES_COLORS[i % SERIES_COLORS.length] }))
    : list.flatMap((r, i) => [
        { key: r.metric, name: r.label, color: SERIES_COLORS[i % SERIES_COLORS.length], asLine: r.metric === lineMetric },
        ...(showCompare && r.buckets.some((b) => b.compare !== undefined) ? [{ key: `${r.metric}:cmp`, name: `${r.label} (prior)`, color: COMPARE_COLOR, compare: true }] : []),
      ]);
  const rows = first.buckets.map((b, i) => {
    const row: Row = { label: formatBucketLabel(b.start, first.grain), start: b.start, end: b.end };
    if (breakdown) for (const k of keys) row[k.key] = b.series?.[k.key] ?? null;
    else for (const r of list) {
      row[r.metric] = r.buckets[i]?.value ?? null;
      if (showCompare) row[`${r.metric}:cmp`] = r.buckets[i]?.compare ?? null;
    }
    return row;
  });
  return { rows, keys };
}

/** Waterfall steps for a cash-flow response: opening → operating → investing → financing → closing. */
export function waterfallSteps(r: ChartSeriesResponse) {
  const b = r.buckets;
  if (!b.length) return [];
  const sum = (k: string) => b.reduce((a, x) => a + (x.series?.[k] ?? 0), 0);
  const opening = b[0].series?.opening ?? 0;
  const steps: Array<{ label: string; base: number; delta: number; value: number; kind: "total" | "up" | "down" }> = [
    { label: "Opening", base: 0, delta: opening, value: opening, kind: "total" },
  ];
  let level = opening;
  for (const [k, label] of [["operating", "Operating"], ["investing", "Investing"], ["financing", "Financing"]] as const) {
    const v = sum(k);
    steps.push({ label, base: v >= 0 ? level : level + v, delta: Math.abs(v), value: v, kind: v >= 0 ? "up" : "down" });
    level += v;
  }
  const closing = b[b.length - 1].series?.closing ?? level;
  steps.push({ label: "Closing", base: 0, delta: closing, value: closing, kind: "total" });
  return steps;
}

function periodText(r?: ChartSeriesResponse) {
  if (!r?.buckets.length) return "";
  return formatBucketRange(r.buckets[0].start, r.buckets[r.buckets.length - 1].end);
}

export function AupulensChart(props: AupulensChartProps) {
  const { kind, height = 320, title, subtitle, drillTo, showCompare = false, lineMetric, loading, error, onRetry, emptyReason, emptyAction } = props;
  const list = useMemo(() => (props.data ? (Array.isArray(props.data) ? props.data : [props.data]) : []), [props.data]);
  const [table, setTable] = useState(Boolean(props.showTable));
  const [active, setActive] = useState<number | null>(null);
  const { ref, width } = useWidth();
  const narrow = width > 0 && width < NARROW;

  if (kind === "stacked_bar" && list.length) assertStackable(list);
  if (kind === "donut" && list.length) assertDonut(list);
  const unit = list[0]?.unit ?? "INR";
  const { rows, keys } = useMemo(() => chartRows(list, showCompare, lineMetric), [list, showCompare, lineMetric]);
  const fmtAxis = (v: number) => formatMetricValue(v, unit, "axis");
  const fmtFull = (v: number | null | undefined) => formatMetricValue(v ?? null, unit, "full");

  const header = (
    <div className="flex items-start justify-between gap-3 border-b border-border px-4 py-3">
      <div className="min-w-0">
        <h3 className="font-sans text-lg tracking-[-0.05em] text-foreground">{title}</h3>
        {subtitle && <p className="mt-0.5 font-mono text-[12px] text-muted-foreground">{subtitle}</p>}
      </div>
      {list.length > 0 && !loading && !error && (
        <Button variant="outline" size="sm" onClick={() => setTable((t) => !t)} aria-expanded={table}>
          {table ? "Hide data" : "View data"}
        </Button>
      )}
    </div>
  );

  if (loading) {
    return (
      <div className="border border-border bg-card">
        {header}
        <Skeleton className="w-full rounded-none" style={{ height }} aria-label={`${title}: loading`} />
      </div>
    );
  }
  if (error) {
    return (
      <div className="border border-border bg-card">
        {header}
        <div className="flex flex-col items-center justify-center gap-3 p-6 text-center" style={{ height }} role="alert">
          <p className="font-mono text-sm text-(--negative-text)">{error}</p>
          {onRetry && <Button variant="outline" size="sm" onClick={onRetry}>Retry</Button>}
        </div>
      </div>
    );
  }

  const empty = list.length === 0 || list.every((r) => r.state === "empty");
  const partial = list.filter((r) => r.state === "partial");
  const total = list[0]?.total;
  const ariaLabel = `${title}${periodText(list[0]) ? `, ${periodText(list[0])}` : ""}, total ${fmtFull(total)}`;

  const drill = (i: number, seriesKey?: string) => {
    const b = list[0]?.buckets[i];
    if (b && drillTo) window.location.assign(drillTo(b, seriesKey));
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!rows.length) return;
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      setActive((i) => {
        const cur = i ?? (e.key === "ArrowRight" ? -1 : rows.length);
        return Math.min(rows.length - 1, Math.max(0, cur + (e.key === "ArrowRight" ? 1 : -1)));
      });
    } else if (e.key === "Enter" && active !== null) drill(active);
  };
  const onClick = (s: any) => {
    const i = Number(s?.activeTooltipIndex ?? s?.activeIndex);
    if (Number.isInteger(i) && i >= 0) drill(i);
  };

  const axis = {
    tick: { fill: TEXT, fontSize: 11 },
    stroke: GRID,
  };
  const tooltip = (
    <Tooltip
      formatter={(v: any, name: any) => [fmtFull(typeof v === "number" ? v : null), name]}
      labelFormatter={(_l: any, payload: any) => {
        const p = payload?.[0]?.payload;
        return p?.start ? formatBucketRange(p.start, p.end) : String(_l ?? "");
      }}
      contentStyle={{ background: "var(--card)", border: `1px solid ${GRID}`, borderRadius: 0, fontFamily: "var(--font-mono, monospace)", fontSize: 12 }}
    />
  );
  const legend = <Legend verticalAlign="bottom" wrapperStyle={{ fontSize: 12, color: TEXT }} />;

  let plot: ReactElement;
  if (kind === "waterfall" && list[0]) {
    const steps = waterfallSteps(list[0]);
    plot = (
      <ComposedChart data={steps} margin={{ top: 8, right: 20, bottom: 4, left: 8 }}>
        <CartesianGrid stroke={GRID} vertical={false} />
        <XAxis dataKey="label" {...axis} />
        <YAxis {...axis} tickFormatter={fmtAxis} tickCount={6} width={78} />
        <Tooltip
          formatter={(_v: any, _n: any, item: any) => [fmtFull(item?.payload?.value), item?.payload?.label]}
          contentStyle={{ background: "var(--card)", border: `1px solid ${GRID}`, borderRadius: 0, fontSize: 12 }}
        />
        <ReferenceLine y={0} stroke={TEXT} />
        <Bar dataKey="base" stackId="w" fill="transparent" isAnimationActive={false} legendType="none" />
        <Bar dataKey="delta" stackId="w" isAnimationActive={false} name="Cash">
          {steps.map((s) => (
            <Cell key={s.label} fill={s.kind === "total" ? SERIES_COLORS[0] : s.kind === "up" ? "var(--positive)" : "var(--negative)"} />
          ))}
        </Bar>
      </ComposedChart>
    );
  } else if (kind === "ageing_bar") {
    // CH-07: one as-at bucket whose members are the fixed ageing buckets; a bar opens that bucket's list.
    const bars = keys.map((k) => ({ label: k.name, value: rows[0]?.[k.key] ?? null }));
    plot = (
      <ComposedChart data={bars} margin={{ top: 8, right: 20, bottom: 4, left: 8 }} accessibilityLayer>
        <CartesianGrid stroke={GRID} vertical={false} />
        <XAxis dataKey="label" {...axis} />
        <YAxis {...axis} tickFormatter={fmtAxis} tickCount={6} width={78} domain={[(min: number) => Math.min(0, min), "auto"]} />
        <ReferenceLine y={0} stroke={TEXT} />
        {tooltip}
        <Bar dataKey="value" name={list[0]?.label} fill={SERIES_COLORS[0]} isAnimationActive={false} cursor={drillTo ? "pointer" : undefined} onClick={(d: any) => drill(0, d?.label ?? d?.payload?.label)} />
      </ComposedChart>
    );
  } else if (kind === "donut" && !narrow && keys.length <= MAX_DONUT_SLICES) {
    const slices = keys.map((k) => ({ name: k.name, value: rows.reduce((a, r) => a + Number(r[k.key] ?? 0), 0), color: k.color }));
    plot = (
      <PieChart>
        <Pie data={slices} dataKey="value" nameKey="name" innerRadius="55%" outerRadius="80%" isAnimationActive={false}>
          {slices.map((s) => <Cell key={s.name} fill={s.color} />)}
        </Pie>
        {tooltip}
        {legend}
      </PieChart>
    );
  } else if (kind === "donut" || (kind === "bar" && rows.length === 1 && list.length === 1 && Boolean(list[0].buckets[0]?.series))) {
    // Shares of one period as a bar, or a donut with too many slices / too little width: a sorted bar of the totals (§63.5).
    const sorted = keys
      .map((k) => ({ label: k.name, value: rows.reduce((a, r) => a + Number(r[k.key] ?? 0), 0) }))
      .sort((a, b) => Number(a.label === OTHER_MEMBER) - Number(b.label === OTHER_MEMBER) || b.value - a.value);
    plot = (
      <ComposedChart data={sorted} layout="vertical" margin={{ top: 8, right: 20, bottom: 4, left: 8 }}>
        <CartesianGrid stroke={GRID} horizontal={false} />
        <XAxis type="number" {...axis} tickFormatter={fmtAxis} tickCount={6} />
        <YAxis
          type="category"
          dataKey="label"
          {...axis}
          width={narrow ? 140 : 216}
          tickFormatter={(v: unknown) => {
            const s = String(v ?? "");
            const max = narrow ? 13 : 20;
            return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
          }}
        />
        {tooltip}
        <Bar dataKey="value" name={list[0]?.label} fill={SERIES_COLORS[0]} isAnimationActive={false} />
      </ComposedChart>
    );
  } else {
    const barLike = kind !== "line" && kind !== "area";
    const yDomain =
      unit === "percent"
        ? ([
            (min: number) => Math.max(0, Math.min(0, Math.floor(min))),
            (max: number) => (max <= 100 ? 100 : Math.ceil(max)),
          ] as [any, any])
        : barLike
          ? ([(min: number) => Math.min(0, min), "auto"] as [any, any])
          : (["auto", "auto"] as [any, any]);
    plot = (
      <ComposedChart data={rows} margin={{ top: 8, right: 24, bottom: 4, left: 8 }} onClick={onClick} accessibilityLayer>
        <CartesianGrid stroke={GRID} vertical={false} />
        <XAxis dataKey="label" {...axis} interval="preserveStartEnd" minTickGap={narrow ? 24 : 8} />
        <YAxis {...axis} tickFormatter={fmtAxis} tickCount={6} width={78} domain={yDomain} />
        <ReferenceLine y={0} stroke={TEXT} />
        {active !== null && rows[active] && <ReferenceLine x={rows[active].label} stroke={TEXT} strokeDasharray="3 3" />}
        {tooltip}
        {legend}
        {keys.map((k) => {
          const line = kind === "line" || kind === "area" || k.asLine || (k.compare && !barLike);
          if (line) {
            return <Line key={k.key} type="linear" dataKey={k.key} name={k.name} stroke={k.color} strokeWidth={2} strokeDasharray={k.compare ? "4 3" : undefined} dot={rows.length <= 31} isAnimationActive={false} connectNulls={false} />;
          }
          return <Bar key={k.key} dataKey={k.key} name={k.name} fill={k.color} stackId={kind === "stacked_bar" ? "s" : undefined} isAnimationActive={false} />;
        })}
      </ComposedChart>
    );
  }

  return (
    <div className="border border-border bg-card" ref={ref}>
      {header}
      {partial.length > 0 && (
        <div className="border-b border-(--warning)/40 bg-(--warning)/10 px-4 py-2 font-mono text-[12px] text-(--warning)" role="status">
          {partial.map((r) => {
            const ex = r.stamp.excluded?.find((x) => x.reason === "unmapped_account");
            const diff = r.stamp.reconciles?.diff;
            return (
              <p key={r.metric}>
                {r.label}: {ex ? `${ex.count} unclassified account(s) totalling ${formatMetricValue(ex.amount, "INR")} are not in this chart; classify them in the chart of accounts.` : ""}
                {diff ? ` Does not reconcile to the statement by ${formatMetricValue(diff, "INR")}.` : ""}
              </p>
            );
          })}
        </div>
      )}
      <div className="relative" style={{ height }}>
        <div
          role="img"
          aria-label={ariaLabel}
          tabIndex={0}
          onKeyDown={onKey}
          className="h-full w-full outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <ResponsiveContainer width="100%" height="100%">{plot}</ResponsiveContainer>
        </div>
        {empty && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 text-center">
            <p className="font-mono text-[13px] text-muted-foreground">{emptyReason ?? "No posted data in this period"}</p>
            {emptyAction && (
              <Link href={emptyAction.href} className="pointer-events-auto font-mono text-[12px] text-(--accent-blue) underline">
                {emptyAction.label}
              </Link>
            )}
          </div>
        )}
      </div>
      {active !== null && rows[active] && (
        <p className="border-t border-border px-4 py-1.5 font-mono text-[12px] text-muted-foreground" aria-live="polite">
          {formatBucketRange(rows[active].start, rows[active].end)}: {keys.map((k) => `${k.name} ${fmtFull(rows[active][k.key] as number | null)}`).join(" · ")}
          {drillTo ? " · Enter to open" : ""}
        </p>
      )}
      {table && (
        <div className="max-h-72 overflow-auto border-t border-border">
          <table className="w-full font-mono text-[12px]">
            <caption className="sr-only">{title} data</caption>
            <thead>
              <tr className="text-left text-muted-foreground">
                <th scope="col" className="px-4 py-1.5 font-normal">Period</th>
                {keys.map((k) => <th key={k.key} scope="col" className="px-4 py-1.5 text-right font-normal">{k.name}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.start} className="border-t border-border">
                  <th scope="row" className="px-4 py-1 text-left font-normal">{formatBucketRange(r.start, r.end)}</th>
                  {keys.map((k) => <td key={k.key} className="px-4 py-1 text-right tabular-nums">{fmtFull(r[k.key] as number | null)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** §63.5 KPI card: the value, a change badge naming its basis, "--" with no badge when there is no data. */
export function MetricKpi({ response, title, higherIsBetter = true, loading }: { response?: ChartSeriesResponse; title?: string; higherIsBetter?: boolean; loading?: boolean }) {
  const last = response?.buckets[response.buckets.length - 1];
  const noData = !response || response.state === "empty";
  const value = noData ? NO_VALUE : formatMetricValue(last?.value, response.unit);
  const change = noData || !last ? null : percentChange(last.value, last.compare);
  const basis = last?.compareStart ? `vs ${formatBucketLabel(last.compareStart, response!.grain)}` : null;
  const good = change === null ? null : higherIsBetter ? change >= 0 : change <= 0;
  return (
    <div className="border border-border bg-card p-5" aria-busy={loading || undefined}>
      <p className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">{title ?? response?.label}</p>
      <p className="mt-3 font-mono text-2xl tabular-nums text-foreground">{loading ? "…" : value}</p>
      <p className="mt-2 font-mono text-[12px] text-muted-foreground">
        {change !== null && (
          <span className={good ? "text-(--positive)" : "text-(--negative-text)"}>{`${change >= 0 ? "+" : ""}${change.toFixed(1)}% `}</span>
        )}
        {basis && change !== null ? basis : last ? formatBucketRange(last.start, last.end) : ""}
      </p>
    </div>
  );
}

