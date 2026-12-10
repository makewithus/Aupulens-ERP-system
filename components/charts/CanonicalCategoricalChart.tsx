"use client";

import { formatMoney } from "@/lib/format/money";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import {
  Area,
  AreaChart,
  Bar,
  CartesianGrid,
  ComposedChart,
  Line,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  ChartArea,
  ChartColumnStacked,
  ChartSpline,
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  ChevronsRight,
  ZoomIn,
  ZoomOut,
  ChevronDown,
  Layers,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { format } from "date-fns";

export type CategoricalChartType = "area" | "line" | "bar";

export interface CategoricalSeriesConfig {
  key: string;
  name: string;
  color: string;
  unit?: string;
}

export interface CanonicalChartStackConfig {
  hasNegative: boolean;
  stackOffset: "sign" | "none";
  areaBaseValue: 0 | undefined;
  seriesStackId: "s" | undefined;
  showZeroReferenceLine: boolean;
}

/** Single-series line charts stay UI Kit monochrome white/gray; multi-series lines use each series color for visual distinction. */
export function resolveCategoricalLineStroke(
  seriesColor: string,
  activeSeriesCount: number,
): string {
  return activeSeriesCount > 1 ? seriesColor : "var(--foreground)";
}

/** Resolve stacking and baseline settings so negative values render below zero without altering positive stacked charts. */
export function resolveCanonicalChartStackConfig(
  visibleData: Record<string, unknown>[],
  activeSeries: Pick<CategoricalSeriesConfig, "key">[],
  stackBars: boolean,
): CanonicalChartStackConfig {
  const hasNegative = visibleData.some((row) =>
    activeSeries.some((s) => (Number(row[s.key]) || 0) < 0),
  );
  return {
    hasNegative,
    stackOffset: stackBars && hasNegative ? "sign" : "none",
    areaBaseValue: !stackBars || hasNegative ? 0 : undefined,
    seriesStackId: stackBars && activeSeries.length > 1 ? "s" : undefined,
    showZeroReferenceLine: hasNegative,
  };
}

/** Determine which categorical tick indices fit without overlap inside the current plot width. */
export function computeVisibleTickIndices(total: number, plotWidth: number): Set<number> {
  if (total <= 1) return new Set([0]);
  const innerWidth = Math.max(240, plotWidth - Y_AXIS_W - 64);
  const maxTicks = Math.min(total, Math.max(2, Math.floor(innerWidth / 88)));
  if (total <= maxTicks) {
    return new Set(Array.from({ length: total }, (_, i) => i));
  }
  const set = new Set<number>();
  for (let s = 0; s < maxTicks; s++) {
    set.add(Math.round((s * (total - 1)) / (maxTicks - 1)));
  }
  return set;
}

export interface CanonicalCategoricalChartProps {
  title?: string;
  subtitle?: string;
  data: Array<Record<string, any>>;
  xAxisKey: string;
  series: CategoricalSeriesConfig[];
  defaultType?: CategoricalChartType;
  stackBars?: boolean;
  height?: number;
  metricLabel?: string;
  metricAggregation?: "sum" | "avg";
  currencyPrefix?: string;
  unit?: string;
  loading?: boolean;
  error?: string | null;
  emptyMessage?: string;
  className?: string;
  headerAction?: ReactNode;
}

const Y_AXIS_W = 56;
const full = new Intl.NumberFormat("en-IN");
// CH-04: one axis format (lakh/crore), lib/format/money.ts.
const compact = { format: (v: number) => formatMoney(v, { style: "axis" }) };

interface ViewSpan {
  from: number;
  to: number;
}

function clampSpan(v: ViewSpan, lo: number, hi: number, minSpan = 1): ViewSpan {
  const span = Math.max(minSpan, Math.min(v.to - v.from, hi - lo));
  if (span >= hi - lo) return { from: lo, to: hi };
  let from = Math.max(lo, Math.min(v.from, hi - span));
  let to = from + span;
  if (to > hi) {
    to = hi;
    from = hi - span;
  }
  return { from, to };
}

function zoomSpan(v: ViewSpan, factor: number, anchor: number, lo: number, hi: number, minSpan = 1): ViewSpan {
  const curSpan = v.to - v.from;
  const newSpan = Math.max(minSpan, Math.min(curSpan * factor, hi - lo));
  const pivot = v.from + anchor * curSpan;
  const from = pivot - anchor * newSpan;
  const to = from + newSpan;
  return clampSpan({ from, to }, lo, hi, minSpan);
}

function panSpan(v: ViewSpan, deltaFraction: number, lo: number, hi: number, minSpan = 1): ViewSpan {
  const span = v.to - v.from;
  const delta = deltaFraction * (hi - lo || 1);
  return clampSpan({ from: v.from + delta, to: v.to + delta }, lo, hi, minSpan);
}

export function CanonicalCategoricalChart({
  title,
  subtitle,
  data = [],
  xAxisKey,
  series,
  defaultType = "area",
  stackBars = true,
  height = 420,
  metricLabel,
  metricAggregation = "sum",
  currencyPrefix,
  unit = "",
  loading = false,
  error = null,
  emptyMessage = "No data recorded to chart yet",
  className,
  headerAction,
}: CanonicalCategoricalChartProps) {
  const [type, setType] = useState<CategoricalChartType>(defaultType);
  const [hiddenKeys, setHiddenKeys] = useState<Set<string>>(() => new Set());
  const uid = useId().replace(/:/g, "_");

  const effectiveCurrency = currencyPrefix || (unit.trim() === "₹" ? "₹" : undefined);
  const effectiveUnit = unit.trim() === "₹" ? "" : unit.trim();

  useEffect(() => {
    setType(defaultType);
  }, [defaultType]);

  const lo = 0;
  const hi = Math.max(0, data.length - 1);
  const minSpan = Math.min(2, Math.max(1, data.length > 3 ? 2 : 1));

  const defaultView = useMemo<ViewSpan>(() => ({ from: lo, to: hi }), [lo, hi]);
  const [view, setView] = useState<ViewSpan>(defaultView);

  // Sync defaultView when data length changes
  useEffect(() => {
    setView({ from: 0, to: Math.max(0, data.length - 1) });
  }, [data.length]);

  const containerRef = useRef<HTMLDivElement>(null);
  const plotRef = useRef<HTMLDivElement>(null);
  const [plotWidth, setPlotWidth] = useState(960);

  useEffect(() => {
    const el = plotRef.current;
    if (!el) return;
    const update = () => {
      if (el.clientWidth > 0) setPlotWidth(el.clientWidth);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Wheel zoom with native non-passive listener to prevent parent page scrolling
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const plotEl = plotRef.current || el;
      const rect = plotEl.getBoundingClientRect();
      const w = rect.width - Y_AXIS_W;
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        const d = e.shiftKey ? e.deltaY : e.deltaX;
        setView((v) => panSpan(v, d / w, lo, hi, minSpan));
      } else {
        const anchor = Math.min(1, Math.max(0, (e.clientX - rect.left) / w));
        const factor = Math.exp(e.deltaY * 0.002);
        setView((v) => zoomSpan(v, factor, anchor, lo, hi, minSpan));
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [lo, hi, minSpan]);

  // Drag pan
  const drag = useRef<{ x: number; v: ViewSpan } | null>(null);
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, v: view };
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    const w = e.currentTarget.getBoundingClientRect().width - Y_AXIS_W;
    const fraction = -(e.clientX - drag.current.x) / w;
    setView(panSpan(drag.current.v, fraction, lo, hi, minSpan));
  };
  const endDrag = () => {
    drag.current = null;
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const actions: Record<string, () => void> = {
      ArrowLeft: () => setView((v) => panSpan(v, -0.15, lo, hi, minSpan)),
      ArrowRight: () => setView((v) => panSpan(v, 0.15, lo, hi, minSpan)),
      "+": () => setView((v) => zoomSpan(v, 0.75, 0.5, lo, hi, minSpan)),
      "=": () => setView((v) => zoomSpan(v, 0.75, 0.5, lo, hi, minSpan)),
      "-": () => setView((v) => zoomSpan(v, 1.35, 0.5, lo, hi, minSpan)),
      "0": () => setView(defaultView),
    };
    if (actions[e.key]) {
      e.preventDefault();
      actions[e.key]();
    }
  };

  const reset = () => {
    setType(defaultType);
    setHiddenKeys(new Set());
    setView(defaultView);
  };

  const zoom = (factor: number) => {
    setView((v) => zoomSpan(v, factor, 0.5, lo, hi, minSpan));
  };

  const pan = (fraction: number) => {
    setView((v) => panSpan(v, fraction, lo, hi, minSpan));
  };

  const toggleSeries = (key: string) => {
    setHiddenKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        if (next.size === series.length) return prev;
        next.delete(key);
      } else {
        if (next.size >= series.length - 1) return prev;
        next.add(key);
      }
      return next;
    });
  };

  // Active series
  const activeSeries = useMemo(() => {
    return series.filter((s) => !hiddenKeys.has(s.key));
  }, [series, hiddenKeys]);

  // Visible slice of data based on view
  const visibleData = useMemo(() => {
    if (!data || data.length === 0) return [];
    const start = Math.max(0, Math.min(Math.floor(view.from), data.length - 1));
    const end = Math.max(start + 1, Math.min(Math.ceil(view.to) + 1, data.length));
    return data.slice(start, end);
  }, [data, view]);

  const visibleTickIndices = useMemo(
    () => computeVisibleTickIndices(visibleData.length, plotWidth),
    [visibleData.length, plotWidth],
  );

  // Window total or average across visible rows
  const windowTotal = useMemo(() => {
    if (visibleData.length === 0) return 0;
    const sum = visibleData.reduce((acc, row) => {
      let rowSum = 0;
      for (const s of activeSeries) {
        rowSum += Number(row[s.key]) || 0;
      }
      return acc + rowSum;
    }, 0);
    return metricAggregation === "avg" ? sum / visibleData.length : sum;
  }, [visibleData, activeSeries, metricAggregation]);

  const stackConfig = useMemo(
    () => resolveCanonicalChartStackConfig(visibleData, activeSeries, stackBars),
    [visibleData, activeSeries, stackBars],
  );

  // Loading state
  if (loading) {
    return (
      <div className={cn("border border-border bg-background p-6 rounded-none", className)}>
        <Skeleton className="h-[420px] w-full rounded-none" />
      </div>
    );
  }

  // Error state
  if (error) {
    return (
      <div className={cn("border border-border bg-background p-8 rounded-none", className)}>
        <div className="flex items-center gap-2 border border-destructive/40 bg-destructive/10 px-4 py-3 font-mono text-sm text-destructive">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      </div>
    );
  }

  // Empty state - Real data integrity rule: never invent or synthesize data
  if (!data || data.length === 0) {
    return (
      <div className={cn("border border-border bg-background p-16 text-center font-mono text-xs text-muted-foreground rounded-none", className)}>
        {emptyMessage}
      </div>
    );
  }

  const formatRangeLabel = (val: any) => {
    const s = String(val ?? "");
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      try {
        const d = new Date(s);
        if (!isNaN(d.getTime())) return format(d, "MMM d, yyyy");
      } catch {}
    }
    return s;
  };

  const startLabel = data[Math.max(0, Math.floor(view.from))]?.[xAxisKey] ?? "1";
  const endLabel = data[Math.min(data.length - 1, Math.ceil(view.to))]?.[xAxisKey] ?? `${data.length}`;

  return (
    <div
      ref={containerRef}
      style={{ overscrollBehavior: "contain", overscrollBehaviorY: "contain" }}
      className={cn("border border-border bg-background text-foreground rounded-none overscroll-contain", className)}
    >
      {/* ── Canonical UI Kit Top Toolbar ── */}
      <div className="flex flex-wrap items-stretch gap-y-3 border-b border-border px-4 py-4 sm:px-6">
        {/* Range indicator */}
        <div className="flex items-center gap-2 pr-4 font-mono text-[14px]">
          <Layers className="h-4 w-4 text-muted-foreground" />
          <span className="border-b border-foreground/60 text-foreground">
            {title ? `${title}: ` : ""}
            <span className="text-muted-foreground font-normal">
              {formatRangeLabel(startLabel)} – {formatRangeLabel(endLabel)}
            </span>
          </span>
        </div>

        {/* Optional Custom Header Action (e.g. Metric/Tab switcher) */}
        {headerAction && (
          <div className="flex items-center border-border px-2 sm:px-4 sm:border-l">
            {headerAction}
          </div>
        )}

        {/* Series Filter Dropdown */}
        <div className="flex items-start gap-4 border-border px-4 sm:border-l sm:first:border-l-0">
          <div>
            <p className="font-mono text-[12px] text-muted-foreground">Series</p>
            <DropdownMenu>
              <DropdownMenuTrigger className="flex items-center gap-1.5 py-0.5 text-[15px] font-mono text-foreground outline-none focus-visible:underline">
                {activeSeries.length === series.length ? "All Series" : `${activeSeries.length} Active`}
                <ChevronDown className="h-4 w-4" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-56 font-mono">
                <DropdownMenuCheckboxItem
                  checked={activeSeries.length === series.length}
                  onSelect={(e) => e.preventDefault()}
                  onCheckedChange={() => setHiddenKeys(new Set())}
                >
                  All Series
                </DropdownMenuCheckboxItem>
                <DropdownMenuSeparator />
                {series.map((s) => (
                  <DropdownMenuCheckboxItem
                    key={s.key}
                    checked={!hiddenKeys.has(s.key)}
                    onSelect={(e) => e.preventDefault()}
                    onCheckedChange={() => toggleSeries(s.key)}
                  >
                    <span className="mr-2 h-2.5 w-2.5" style={{ background: s.color }} />
                    {s.name}
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        {/* Granularity / View Mode */}
        <div className="flex items-start gap-4 border-border px-4 sm:border-l sm:first:border-l-0">
          <div>
            <p className="font-mono text-[12px] text-muted-foreground">Display</p>
            <DropdownMenu>
              <DropdownMenuTrigger className="flex items-center gap-1.5 py-0.5 text-[15px] font-mono text-foreground outline-none focus-visible:underline">
                {view.to - view.from + 1 >= data.length ? "Full Dataset" : "Windowed View"}
                <ChevronDown className="h-4 w-4" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="font-mono">
                <DropdownMenuRadioGroup
                  value={view.to - view.from + 1 >= data.length ? "all" : "window"}
                  onValueChange={(val) => {
                    if (val === "all") setView(defaultView);
                    else setView({ from: 0, to: Math.min(4, Math.max(1, data.length - 1)) });
                  }}
                >
                  <DropdownMenuRadioItem value="all">Full Dataset ({data.length} items)</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="window">Focused Slice</DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        {/* Type switcher + Reset button */}
        <div className="ml-auto flex items-center gap-4">
          <div className="flex border border-border" role="radiogroup" aria-label="Chart type">
            {([
              ["area", ChartArea, "Stacked Area Chart"],
              ["line", ChartSpline, "Line Chart"],
              ["bar", ChartColumnStacked, "Stacked Bar Chart"],
            ] as const).map(([k, Icon, lbl]) => (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={type === k}
                aria-label={lbl}
                title={lbl}
                onClick={() => setType(k)}
                className={cn(
                  "flex h-10 w-10 items-center justify-center border-l border-border first:border-l-0 transition-colors",
                  type === k ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground"
                )}
              >
                <Icon className="h-4 w-4" />
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={reset}
            className="font-mono text-sm text-muted-foreground hover:text-foreground"
          >
            Reset
          </button>
        </div>
      </div>

      {/* ── Legend row + Total Readout ── */}
      <div className="flex flex-col gap-2 px-4 pt-4 font-mono text-[13px] sm:flex-row sm:items-start sm:px-6">
        <div className="min-w-0 flex-1 flex items-center gap-4 text-muted-foreground">
          <span className="flex shrink-0 items-center gap-1 border-r border-border pr-3">Series</span>
          <span className="flex flex-wrap gap-x-4 gap-y-1">
            {activeSeries.map((s) => (
              <button
                key={s.key}
                type="button"
                onClick={() => toggleSeries(s.key)}
                className="flex items-center gap-1.5 transition-opacity hover:opacity-80"
              >
                <span className="h-2.5 w-2.5" style={{ background: s.color }} />
                {s.name}
              </button>
            ))}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-3 whitespace-nowrap font-mono text-[13px]">
          <span className="text-muted-foreground">{metricLabel || "Total Volume"}</span>
          <span className="h-4 w-px bg-border" />
          <span className="font-medium text-foreground">
            {effectiveCurrency ? `${effectiveCurrency} ` : ""}
            {full.format(Math.round(windowTotal))}
            {effectiveUnit ? ` ${effectiveUnit}` : ""}
          </span>
        </div>
      </div>

      {/* ── Main Plot Area (wheel = zoom, drag = pan, shift+wheel = pan, dbl-click = reset) ── */}
      <div
        ref={plotRef}
        tabIndex={0}
        role="application"
        aria-label="Interactive chart. Scroll to zoom, drag to move, double-click to reset."
        onKeyDown={onKeyDown}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={reset}
        style={{
          overscrollBehavior: "contain",
          overscrollBehaviorY: "contain",
          ...(height ? { height: `${height}px` } : {}),
        }}
        className={cn(
          "cursor-grab touch-none select-none overscroll-contain px-2 pt-4 outline-none focus-visible:ring-1 focus-visible:ring-ring active:cursor-grabbing sm:px-4",
          !height && "h-[420px]"
        )}
      >
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart
            data={visibleData}
            stackOffset={stackConfig.stackOffset}
            margin={{ top: 8, right: 24, bottom: 24, left: 40 }}
            barCategoryGap={visibleData.length > 8 ? 2 : "20%"}
          >
            <defs>
              {series.map((s) => (
                <linearGradient key={s.key} id={`cat-grad-${uid}-${s.key}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={s.color} stopOpacity={0.45} />
                  <stop offset="100%" stopColor={s.color} stopOpacity={0.02} />
                </linearGradient>
              ))}
            </defs>

            <CartesianGrid stroke="var(--border)" strokeDasharray="2 4" vertical={false} />

            <XAxis
              dataKey={xAxisKey}
              tickLine={false}
              axisLine={false}
              interval={0}
              height={44}
              padding={type === "bar" ? { left: 10, right: 10 } : { left: 32, right: 32 }}
              tick={(props: any) => {
                const { x, y, payload, index } = props;
                if (!payload || payload.value === undefined || payload.value === null) return null;
                if (visibleTickIndices && !visibleTickIndices.has(index)) return null;
                let text = String(payload.value);
                if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
                  try {
                    const parsed = new Date(text);
                    if (!isNaN(parsed.getTime())) {
                      text = format(parsed, "d MMM");
                    }
                  } catch { }
                } else if (text.length > 14) {
                  text = text.slice(0, 12) + "…";
                }
                return (
                  <text
                    x={x}
                    y={y + 16}
                    textAnchor="middle"
                    fill="var(--muted-foreground)"
                    fontSize={11}
                    fontFamily="var(--font-roboto-mono)"
                  >
                    {text}
                  </text>
                );
              }}
            />

            <YAxis
              orientation="right"
              width={Y_AXIS_W}
              tickLine={false}
              axisLine={false}
              tickCount={7}
              tick={{
                fill: "var(--muted-foreground)",
                fontSize: 12,
                fontFamily: "var(--font-roboto-mono)",
              }}
              tickFormatter={(v: number) => compact.format(v)}
            />

            {stackConfig.showZeroReferenceLine && (
              <ReferenceLine y={0} stroke="var(--border)" strokeWidth={1} />
            )}

            <Tooltip
              isAnimationActive={false}
              cursor={type === "line" ? { stroke: "var(--muted-foreground)", strokeWidth: 1 } : { fill: "var(--muted)", opacity: 0.4 }}
              content={({ active, payload, label }) => {
                if (!active || !payload?.length) return null;
                const row = payload[0].payload;
                return (
                  <div className="min-w-[220px] border border-border bg-card px-4 py-3 font-mono text-[13px] text-card-foreground shadow-lg">
                    <p className="mb-2 font-medium text-foreground border-b border-border pb-1">
                      {label || row[xAxisKey]}
                    </p>
                    <ul className="space-y-1">
                      {activeSeries.map((s) => {
                        const sUnit = (s.unit || "").trim();
                        const isCur = effectiveCurrency || sUnit === "₹";
                        const itemUnit = isCur ? "" : sUnit || effectiveUnit;
                        return (
                          <li key={s.key} className="flex justify-between items-center gap-6">
                            <span className="flex items-center gap-2 text-muted-foreground">
                              <span className="h-2.5 w-2.5" style={{ background: s.color }} />
                              {s.name}:
                            </span>
                            <span className="tabular-nums font-medium text-foreground">
                              {row[s.key] !== undefined
                                ? `${isCur ? "₹ " : ""}${full.format(row[s.key])}${itemUnit ? ` ${itemUnit}` : ""}`
                                : "-"}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                );
              }}
            />

            {/* Type rendering */}
            {activeSeries.map((s) => {
              if (type === "area") {
                return (
                  <g key={s.key}>
                    {visibleData.length === 1 && (
                      <Bar
                        dataKey={s.key}
                        name={s.name}
                        fill={s.color}
                        opacity={0.35}
                        barSize={48}
                        isAnimationActive={false}
                      />
                    )}
                    <Area
                      type="monotone"
                      dataKey={s.key}
                      name={s.name}
                      baseValue={stackConfig.areaBaseValue}
                      stroke={s.color}
                      fill={`url(#cat-grad-${uid}-${s.key})`}
                      fillOpacity={1}
                      strokeWidth={1.5}
                      stackId={stackConfig.seriesStackId}
                      isAnimationActive={false}
                      dot={visibleData.length <= 3 ? { r: 5, fill: s.color, stroke: "var(--card)", strokeWidth: 2 } : false}
                      activeDot={{ r: 7 }}
                    />
                  </g>
                );
              }
              if (type === "line") {
                const lineStroke = resolveCategoricalLineStroke(s.color, activeSeries.length);
                return (
                  <Line
                    key={s.key}
                    type="linear"
                    dataKey={s.key}
                    name={s.name}
                    stroke={lineStroke}
                    strokeWidth={1.5}
                    dot={visibleData.length <= 1 ? { r: 5, fill: lineStroke } : false}
                    activeDot={{ r: 4, fill: "var(--background)", stroke: lineStroke }}
                    isAnimationActive={false}
                  />
                );
              }
              return (
                <Bar
                  key={s.key}
                  dataKey={s.key}
                  name={s.name}
                  fill={s.color}
                  stackId={stackConfig.seriesStackId}
                  maxBarSize={80}
                  isAnimationActive={false}
                />
              );
            })}
          </ComposedChart>
        </ResponsiveContainer>
      </div>

      {/* ── Canonical UI Kit Footer Navigation Bar (<<, <, ZoomOut, ZoomIn, >, >>) ── */}
      <div className="flex flex-wrap items-center gap-3 border-t border-border px-4 py-3 sm:px-6">
        <div className="flex border border-border">
          <NavButton
            label="Jump to start"
            onClick={() => setView((v) => clampSpan({ from: lo, to: lo + (v.to - v.from) }, lo, hi, minSpan))}
          >
            <ChevronsRight className="h-4 w-4 rotate-180" />
          </NavButton>
          <NavButton label="Move to past" onClick={() => pan(-0.25)}>
            <ChevronLeft className="h-4 w-4" />
          </NavButton>
          <NavButton label="Zoom out" onClick={() => zoom(1.5)}>
            <ZoomOut className="h-4 w-4" />
          </NavButton>
          <NavButton label="Zoom in" onClick={() => zoom(1 / 1.5)}>
            <ZoomIn className="h-4 w-4" />
          </NavButton>
          <NavButton label="Move to future" onClick={() => pan(0.25)}>
            <ChevronRight className="h-4 w-4" />
          </NavButton>
          <NavButton
            label="Jump to latest"
            onClick={() => setView((v) => clampSpan({ from: hi - (v.to - v.from), to: hi }, lo, hi, minSpan))}
          >
            <ChevronsRight className="h-4 w-4" />
          </NavButton>
        </div>

        <p className="font-mono text-[11px] text-muted-foreground">
          Scroll to zoom · drag or ←/→ to move · Shift+scroll to pan · double-click to reset
        </p>
      </div>

      {/* ── Canonical Overview Navigator Strip with Interactive Brush Handles ── */}
      <CategoricalNavigator
        data={data}
        view={view}
        lo={lo}
        hi={hi}
        xAxisKey={xAxisKey}
        seriesKey={activeSeries[0]?.key || "value"}
        onChange={(v) => setView(clampSpan(v, lo, hi, minSpan))}
      />
    </div>
  );
}

function NavButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="flex h-8 w-8 items-center justify-center border-l border-border text-muted-foreground first:border-l-0 hover:bg-muted hover:text-foreground transition-colors"
    >
      {children}
    </button>
  );
}

/** Overview strip of full dataset with a draggable / resizable window, matching UI Kit stock navigator */
function CategoricalNavigator({
  data,
  view,
  lo,
  hi,
  xAxisKey,
  seriesKey,
  onChange,
}: {
  data: Array<Record<string, any>>;
  view: ViewSpan;
  lo: number;
  hi: number;
  xAxisKey: string;
  seriesKey: string;
  onChange: (v: ViewSpan) => void;
}) {
  const range = hi - lo || 1;
  const left = Math.max(0, Math.min(100, ((view.from - lo) / range) * 100));
  const width = Math.max(((view.to - view.from) / range) * 100, 4);
  const drag = useRef<{ mode: "move" | "l" | "r"; x: number; v: ViewSpan; w: number } | null>(null);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const mode = (e.target as HTMLElement).dataset.role as "move" | "l" | "r" | undefined;
    e.currentTarget.setPointerCapture(e.pointerId);
    if (!mode) {
      const targetIndex = lo + ((e.clientX - rect.left) / rect.width) * range;
      const half = (view.to - view.from) / 2;
      onChange({ from: targetIndex - half, to: targetIndex + half });
      drag.current = { mode: "move", x: e.clientX, v: { from: targetIndex - half, to: targetIndex + half }, w: rect.width };
      return;
    }
    drag.current = { mode, x: e.clientX, v: view, w: rect.width };
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const dt = ((e.clientX - d.x) / d.w) * range;
    if (d.mode === "move") {
      onChange({ from: d.v.from + dt, to: d.v.to + dt });
    } else if (d.mode === "l") {
      onChange({ from: Math.min(d.v.from + dt, d.v.to - 1), to: d.v.to });
    } else {
      onChange({ from: d.v.from, to: Math.max(d.v.to + dt, d.v.from + 1) });
    }
  };

  const end = () => {
    drag.current = null;
  };

  return (
    <div className="px-4 pb-4 sm:px-6">
      <div
        style={{ overscrollBehavior: "contain", overscrollBehaviorY: "contain" }}
        className="relative h-12 cursor-pointer touch-none select-none border border-border overscroll-contain"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={end}
        onPointerCancel={end}
        aria-hidden
      >
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={data} margin={{ top: 4, right: 0, bottom: 0, left: 0 }}>
            <Area
              dataKey={seriesKey}
              type="monotone"
              stroke="var(--muted-foreground)"
              fill="var(--muted-foreground)"
              fillOpacity={0.15}
              strokeWidth={1}
              isAnimationActive={false}
            />
          </AreaChart>
        </ResponsiveContainer>

        {/* Draggable highlight window */}
        <div
          data-role="move"
          className="absolute inset-y-0 cursor-grab border-x border-foreground/60 bg-foreground/10 active:cursor-grabbing"
          style={{ left: `${left}%`, width: `${width}%` }}
        >
          <div data-role="l" className="absolute -left-1.5 inset-y-0 w-3 cursor-ew-resize" />
          <div data-role="r" className="absolute -right-1.5 inset-y-0 w-3 cursor-ew-resize" />
        </div>
      </div>

      <div className="mt-1 flex justify-between font-mono text-[11px] text-muted-foreground">
        <span className="truncate max-w-[48%]">{String(data[0]?.[xAxisKey] ?? "Start")}</span>
        <span className="truncate max-w-[48%] text-right">{String(data[data.length - 1]?.[xAxisKey] ?? "End")}</span>
      </div>
    </div>
  );
}
