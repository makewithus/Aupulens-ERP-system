"use client";

import { formatMoney } from "@/lib/format/money";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import {
  Area, AreaChart, Bar, CartesianGrid, ComposedChart, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from "recharts";
import {
  addMonths, eachDayOfInterval, endOfMonth, endOfWeek, format, isSameDay, isSameMonth, isToday, startOfMonth, startOfWeek, subMonths, startOfDay,
} from "date-fns";
import {
  ArrowDown, ArrowUp, CalendarDays, ChartArea, ChartColumnStacked, ChartSpline, ChevronDown, ChevronLeft, ChevronRight,
  ChevronsRight, Eye, EyeOff, ZoomIn, ZoomOut, AlertCircle,
} from "lucide-react";
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import {
  DAY_MS, FLOW_MODULES, aggregate, bucketStart, clampView, generateFlowDataset, minSpan, panView, zoomView,
  type Interval, type ModuleKey, type View,
} from "@/lib/charts/flowExplorer";

export type ChartType = "area" | "line" | "bar";
type ShowBy = "source" | "destination";

export interface FlowDataPoint {
  date: string;
  value?: number;
  inflow?: number;
  outflow?: number;
  net?: number;
  [key: string]: any;
}

export interface AnalyticsExplorerChartProps {
  defaultType?: ChartType;
  data?: FlowDataPoint[];
  series?: Array<{ key: string; name: string; color: string }>;
  metricLabel?: string;
  metricAggregation?: "sum" | "latest";
  primaryMetricKey?: string;
  currencyPrefix?: string;
  valueSuffix?: string;
  title?: string;
  flowTimeframes?: boolean;
  loading?: boolean;
  error?: string | null;
  isDemo?: boolean;
  className?: string;
}

const ALL = FLOW_MODULES.map((m) => m.key) as ModuleKey[];
const Y_AXIS_W = 56; // keep in sync with <YAxis width>; used to map pointer x → plot fraction
// CH-04: one axis format (lakh/crore), lib/format/money.ts.
const compact = { format: (v: number) => formatMoney(v, { style: "axis" }) };
const full = new Intl.NumberFormat("en-IN");

function formatCurrencyValue(value: number, currencyPrefix = ""): string {
  const formatted = full.format(Math.abs(value));
  if (!currencyPrefix) return value < 0 ? `-${formatted}` : formatted;
  return value < 0 ? `-${currencyPrefix} ${formatted}` : `${currencyPrefix} ${formatted}`;
}

export function resolveCustomSeries(
  data?: FlowDataPoint[],
  series?: Array<{ key: string; name: string; color: string }>,
  metricLabel?: string,
): Array<{ key: string; name: string; color: string }> {
  if (series && series.length > 0) return series;
  if (!data || data.length === 0) return [];
  const sample = data[0];
  // Only treat as multi-series cash/flow when outflow or net actually exists;
  // single-series callers that pass `inflow` alongside `value` (e.g. CRM ROI/Revenue)
  // must stay single-series instead of inventing empty Outflow/Net Flow rows.
  if (sample.outflow !== undefined || sample.net !== undefined) {
    const inferred: Array<{ key: string; name: string; color: string }> = [
      { key: "inflow", name: "Inflow", color: "#8AE06C" },
    ];
    if (sample.outflow !== undefined) {
      inferred.push({ key: "outflow", name: "Outflow", color: "#F56868" });
    }
    if (sample.net !== undefined) {
      inferred.push({ key: "net", name: "Net Flow", color: "#6CADF5" });
    }
    return inferred;
  }
  return [
    { key: "value", name: metricLabel || "Transactions", color: "#8AE06C" },
  ];
}

export function isDerivedCashFlowSeries(series: ReadonlyArray<{ key: string }>): boolean {
  const keys = new Set(series.map((s) => s.key));
  return keys.has("inflow") && keys.has("net");
}

export function computeCustomBucketRow(
  d: FlowDataPoint,
  customSeries: ReadonlyArray<{ key: string }>,
  existing?: { t: number; total: number; navActivity?: number; __latestT?: number; [key: string]: number | undefined },
  bucketTimestamp = 0,
  metricAggregation: "sum" | "latest" = "sum",
  pointTimestamp?: number,
): { t: number; total: number; navActivity?: number; __latestT?: number; [key: string]: number | undefined } {
  const cashFlow = isDerivedCashFlowSeries(customSeries);
  const ptT =
    pointTimestamp !== undefined && !Number.isNaN(pointTimestamp)
      ? pointTimestamp
      : d.date
      ? new Date(d.date).getTime()
      : bucketTimestamp;
  const effectivePtT = Number.isNaN(ptT) ? bucketTimestamp : ptT;

  if (
    metricAggregation === "latest" &&
    existing &&
    existing.__latestT !== undefined &&
    effectivePtT < existing.__latestT
  ) {
    return existing;
  }

  const row: { t: number; total: number; navActivity?: number; __latestT?: number; [key: string]: number | undefined } =
    existing
      ? { ...existing }
      : { t: bucketTimestamp, total: 0, ...(cashFlow ? { navActivity: 0 } : {}) };
  if (!existing) {
    for (const s of customSeries) row[s.key] = 0;
  }

  const isLatestMode = metricAggregation === "latest";
  let nonDerivedSum = 0;
  for (const s of customSeries) {
    let val = 0;
    if (s.key === "value") {
      val = Number(d.value ?? d.inflow ?? d.count ?? d.total ?? 0) || 0;
    } else if (s.key === "inflow") {
      val = Number(d.inflow ?? d.value ?? 0) || 0;
    } else if (s.key === "outflow") {
      val = Math.abs(Number(d.outflow ?? 0) || 0);
    } else if (s.key === "net") {
      const inf = Number(d.inflow ?? d.value ?? 0) || 0;
      const out = Math.abs(Number(d.outflow ?? 0) || 0);
      val = Number(d.net ?? (inf - out)) || 0;
    } else if (d[s.key] !== undefined) {
      val = Number(d[s.key]) || 0;
    }
    row[s.key] = isLatestMode ? val : (row[s.key] ?? 0) + val;
    if (s.key !== "net") {
      nonDerivedSum += val;
    }
  }

  if (isLatestMode) {
    row.__latestT = effectivePtT;
  }

  if (cashFlow) {
    const inf = Number(row.inflow) || 0;
    const out = Number(row.outflow) || 0;
    row.net = inf - out;
    row.total = row.net;
    row.navActivity = inf + out;
  } else {
    const primaryVal = Number(d.value ?? d.inflow ?? d.count ?? d.total ?? nonDerivedSum) || 0;
    if (isLatestMode) {
      if (!customSeries.some((s) => s.key === "value")) row.value = primaryVal;
      if (!customSeries.some((s) => s.key === "inflow")) row.inflow = primaryVal;
      row.total = nonDerivedSum !== 0 ? nonDerivedSum : primaryVal;
    } else {
      if (!row.value && primaryVal) row.value = primaryVal;
      if (!row.inflow && primaryVal) row.inflow = primaryVal;
      row.total = (row.total ?? 0) + (nonDerivedSum !== 0 ? nonDerivedSum : primaryVal);
    }
  }
  return row;
}

export function resolveCustomHeaderMetric(
  customSeries: ReadonlyArray<{ key: string; name: string }>,
  activeSeries: ReadonlyArray<{ key: string; name: string }>,
  metricLabel?: string,
  primaryMetricKey?: string,
): { label: string; hasActiveSeries: boolean } {
  if (customSeries.length > 0 && activeSeries.length === 0) {
    return { label: "No Active Series", hasActiveSeries: false };
  }
  const activeKeys = new Set(activeSeries.map((s) => s.key));
  const cashFlow = isDerivedCashFlowSeries(customSeries);

  if (cashFlow) {
    if (activeKeys.has("inflow")) {
      return {
        label: metricLabel || activeSeries.find((s) => s.key === "inflow")?.name || "Inflow",
        hasActiveSeries: true,
      };
    }
    if (activeKeys.has("outflow")) {
      return {
        label: activeSeries.find((s) => s.key === "outflow")?.name || "Outflow",
        hasActiveSeries: true,
      };
    }
    return {
      label: activeSeries.find((s) => s.key === "net")?.name || "Net Flow",
      hasActiveSeries: true,
    };
  }

  if (primaryMetricKey) {
    if (activeKeys.has(primaryMetricKey)) {
      const primary = activeSeries.find((s) => s.key === primaryMetricKey);
      return { label: metricLabel || primary?.name || "Total Volume", hasActiveSeries: true };
    }
    if (activeSeries.length === 1) {
      return { label: activeSeries[0].name, hasActiveSeries: true };
    }
    return {
      label: activeSeries.map((s) => s.name).join(" + "),
      hasActiveSeries: true,
    };
  }

  if (customSeries.length > 1) {
    if (activeSeries.length === 1) {
      return { label: activeSeries[0].name, hasActiveSeries: true };
    }
    if (activeSeries.length < customSeries.length) {
      return { label: activeSeries.map((s) => s.name).join(" + "), hasActiveSeries: true };
    }
  }

  return {
    label: metricLabel || customSeries[0]?.name || "Total Volume",
    hasActiveSeries: activeSeries.length > 0,
  };
}

export function computeCustomWindowTotal(
  visible: ReadonlyArray<Record<string, any>>,
  customSeries: ReadonlyArray<{ key: string }>,
  activeSeries: ReadonlyArray<{ key: string }>,
  metricAggregation: "sum" | "latest" = "sum",
  primaryMetricKey?: string,
): number {
  if (visible.length === 0 || (customSeries.length > 0 && activeSeries.length === 0)) return 0;
  const activeKeys = new Set(activeSeries.map((s) => s.key));
  const cashFlow = isDerivedCashFlowSeries(customSeries);

  if (metricAggregation === "latest") {
    let latestRow: Record<string, any> | undefined;
    for (let i = visible.length - 1; i >= 0; i--) {
      if (!visible[i].__syntheticGap) {
        latestRow = visible[i];
        break;
      }
    }
    if (!latestRow) return 0;
    if (cashFlow) {
      const targetKey = activeKeys.has("inflow")
        ? "inflow"
        : activeKeys.has("outflow")
        ? "outflow"
        : "net";
      return Number(latestRow[targetKey]) || 0;
    }
    if (primaryMetricKey && activeKeys.has(primaryMetricKey)) {
      return Number(latestRow[primaryMetricKey]) || 0;
    }
    if (activeSeries.length === 1) {
      return Number(latestRow[activeSeries[0].key] ?? latestRow.total) || 0;
    }
    if (customSeries.length === 1) {
      return Number(latestRow[customSeries[0].key] ?? latestRow.total) || 0;
    }
    return activeSeries.reduce((acc, s) => acc + (Number(latestRow[s.key]) || 0), 0);
  }

  if (cashFlow) {
    const targetKey = activeKeys.has("inflow")
      ? "inflow"
      : activeKeys.has("outflow")
      ? "outflow"
      : "net";
    return visible.reduce((acc, r) => acc + (Number(r[targetKey]) || 0), 0);
  }
  if (primaryMetricKey && activeKeys.has(primaryMetricKey)) {
    return visible.reduce((acc, r) => acc + (Number(r[primaryMetricKey]) || 0), 0);
  }
  if (customSeries.length > 1) {
    return visible.reduce((acc, r) => {
      let rowSum = 0;
      for (const s of activeSeries) {
        rowSum += Number(r[s.key]) || 0;
      }
      return acc + rowSum;
    }, 0);
  }
  return visible.reduce((acc, r) => acc + (Number(r.total) || 0), 0);
}

const PRESETS: { label: string; range: (end: number) => View }[] = [
  {
    label: "Today",
    range: () => {
      const today = startOfDay(new Date()).getTime();
      return { from: today, to: today };
    },
  },
  {
    label: "Yesterday",
    range: () => {
      const yest = startOfDay(new Date()).getTime() - DAY_MS;
      return { from: yest, to: yest };
    },
  },
  {
    label: "Last week",
    range: (e) => {
      const end = Math.max(e, startOfDay(new Date()).getTime());
      return { from: end - 7 * DAY_MS, to: end };
    },
  },
  {
    label: "Last month",
    range: (e) => {
      const end = Math.max(e, startOfDay(new Date()).getTime());
      return { from: subMonths(end, 1).getTime(), to: end };
    },
  },
  {
    label: "Last 3 months",
    range: (e) => {
      const end = Math.max(e, startOfDay(new Date()).getTime());
      return { from: subMonths(end, 3).getTime(), to: end };
    },
  },
  {
    label: "Last 6 months",
    range: (e) => {
      const end = Math.max(e, startOfDay(new Date()).getTime());
      return { from: subMonths(end, 6).getTime(), to: end };
    },
  },
  {
    label: "Last year",
    range: (e) => {
      const end = Math.max(e, startOfDay(new Date()).getTime());
      return { from: subMonths(end, 12).getTime(), to: end };
    },
  },
];

export function AnalyticsExplorerChart({
  defaultType = "area",
  data,
  series,
  metricLabel,
  metricAggregation = "sum",
  primaryMetricKey,
  currencyPrefix = "₹",
  valueSuffix,
  title,
  flowTimeframes,
  loading = false,
  error = null,
  isDemo = false,
  className,
}: AnalyticsExplorerChartProps) {
  // If in loading state, show skeleton
  if (loading) {
    return (
      <div className="border border-border bg-background p-6">
        <Skeleton className="h-[420px] w-full rounded-none" />
      </div>
    );
  }

  // If in error state, show error message
  if (error) {
    return (
      <div className="border border-border bg-background p-8">
        <div className="flex items-center gap-2 border border-destructive/40 bg-destructive/10 px-4 py-3 font-mono text-sm text-destructive">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      </div>
    );
  }

  // In production/real mode, strictly require real data with >= 2 points — never invent or synthesize data.
  if (!isDemo) {
    if (!data || data.length < 2) {
      return (
        <div className="border border-border bg-background p-16 text-center font-mono text-xs text-muted-foreground">
          {metricLabel ? `Not enough ${metricLabel.toLowerCase()} data recorded to chart yet` : "Not enough data recorded to chart yet"}
        </div>
      );
    }
  }

  return (
    <AnalyticsExplorerChartInner
      defaultType={defaultType}
      data={data}
      series={series}
      metricLabel={metricLabel}
      metricAggregation={metricAggregation}
      primaryMetricKey={primaryMetricKey}
      currencyPrefix={currencyPrefix}
      valueSuffix={valueSuffix}
      title={title}
      isDemo={isDemo}
      className={className}
    />
  );
}

function AnalyticsExplorerChartInner({
  defaultType = "area",
  data,
  series,
  metricLabel,
  metricAggregation = "sum",
  primaryMetricKey,
  currencyPrefix = "₹",
  valueSuffix,
  title,
  isDemo = false,
  className,
}: AnalyticsExplorerChartProps) {
  const isCustomData = !isDemo && Boolean(data && data.length > 0);

  // If custom data, calculate range and rows from real points
  const customSeries = useMemo(
    () => resolveCustomSeries(data, series, metricLabel),
    [data, metricLabel, series],
  );
  const isCashFlow = useMemo(
    () => isCustomData && isDerivedCashFlowSeries(customSeries),
    [isCustomData, customSeries],
  );

  // Fallback mock dataset ONLY used if isDemo is explicitly true (for /ui-kit reference page)
  const ds = useMemo(() => (isDemo ? generateFlowDataset() : null), [isDemo]);

  const [type, setType] = useState<ChartType>(defaultType);
  const [interval, setIntervalKind] = useState<Interval>("day");
  const [showBy, setShowBy] = useState<ShowBy>("source");
  const [src, setSrc] = useState(() => new Set(ALL));
  const [dst, setDst] = useState(() => new Set(ALL));
  const [showSrc, setShowSrc] = useState(true);
  const [showDst, setShowDst] = useState(true);
  const [hiddenKeys, setHiddenKeys] = useState<Set<string>>(() => new Set());

  // Bounds
  const { lo, hi } = useMemo(() => {
    const todayMidnight = startOfDay(new Date()).getTime();
    if (isCustomData && data && data.length > 0) {
      const timestamps = data.map((d) => startOfDay(new Date(d.date)).getTime()).filter((t) => !isNaN(t)).sort((a, b) => a - b);
      if (timestamps.length === 0) {
        return { lo: todayMidnight - 30 * DAY_MS, hi: todayMidnight };
      }
      const minT = timestamps[0];
      const maxT = timestamps[timestamps.length - 1];
      // Bound MUST extend up to today so real-time status and Today date filter work seamlessly
      const effectiveHi = Math.max(maxT, todayMidnight);
      const effectiveLo = Math.min(minT, effectiveHi - 7 * DAY_MS);
      return { lo: effectiveLo, hi: effectiveHi };
    }
    if (ds) {
      return { lo: ds.start, hi: ds.start + (ds.days - 1) * DAY_MS };
    }
    return { lo: todayMidnight - 365 * DAY_MS, hi: todayMidnight };
  }, [isCustomData, data, ds]);

  const defaultView = useMemo(() => {
    if (hi - lo > 365 * DAY_MS) {
      return PRESETS[6].range(hi);
    }
    return { from: lo, to: hi };
  }, [lo, hi]);

  const [view, setView] = useState<View>(defaultView);

  // Keep view aligned with defaultView when date bounds change or data finishes loading
  useEffect(() => {
    setView(defaultView);
  }, [defaultView]);

  // Aggregate rows
  const rows: Array<{ t: number; total: number; navActivity?: number; [key: string]: any }> = useMemo(() => {
    if (isCustomData && data) {
      // 1. Accumulate real incoming data points into bucket map
      const rawMap = new Map<number, { t: number; total: number; navActivity?: number; [key: string]: number | undefined }>();
      for (const d of data) {
        const rawT = new Date(d.date).getTime();
        if (isNaN(rawT)) continue;
        const bT = bucketStart(rawT, interval);
        const row = computeCustomBucketRow(d, customSeries, rawMap.get(bT), bT, metricAggregation, rawT);
        rawMap.set(bT, row);
      }

      // 2. Generate continuous timeline from lo to hi so X-axis has uniform physical calendar spacing
      const continuousRows: Array<{ t: number; total: number; navActivity?: number; [key: string]: any }> = [];
      const startT = bucketStart(lo, interval);
      const endT = bucketStart(hi, interval);

      let curr = new Date(startT);
      const endD = new Date(endT);
      const MAX_STEPS = 2000;
      let steps = 0;

      while (curr.getTime() <= endD.getTime() && steps < MAX_STEPS) {
        steps++;
        const t = curr.getTime();
        const existing = rawMap.get(t);
        if (existing) {
          continuousRows.push(existing);
        } else {
          const emptyRow: { t: number; total: number; navActivity?: number; __syntheticGap?: boolean; [key: string]: any } = {
            t,
            total: 0,
            __syntheticGap: true,
            ...(isCashFlow ? { navActivity: 0 } : {}),
          };
          for (const s of customSeries) emptyRow[s.key] = 0;
          continuousRows.push(emptyRow);
        }

        if (interval === "month") {
          curr = startOfMonth(addMonths(curr, 1));
        } else if (interval === "week") {
          curr = new Date(curr.getTime() + 7 * DAY_MS);
        } else {
          curr = new Date(curr.getTime() + DAY_MS);
        }
      }

      return continuousRows;
    }
    if (ds) {
      return aggregate(ds, interval, src, dst, showBy);
    }
    return [];
  }, [isCustomData, isCashFlow, data, customSeries, ds, interval, src, dst, showBy, lo, hi, metricAggregation]);

  const first = bucketStart(view.from, interval);
  const visible = useMemo(() => rows.filter((r) => r.t >= first && r.t <= view.to), [rows, first, view.to]);

  const stacked = useMemo(() => {
    if (isCustomData) {
      return customSeries.filter((s) => !hiddenKeys.has(s.key));
    }
    return FLOW_MODULES.filter((m) => (showBy === "source" ? src : dst).has(m.key));
  }, [isCustomData, customSeries, hiddenKeys, showBy, src, dst]);

  const headerMetric = useMemo(() => {
    if (isCustomData) {
      return resolveCustomHeaderMetric(customSeries, stacked, metricLabel, primaryMetricKey);
    }
    return {
      label: stacked.length === 0 ? "No Active Series" : metricLabel || "Total Volume",
      hasActiveSeries: stacked.length > 0,
    };
  }, [isCustomData, customSeries, stacked, metricLabel, primaryMetricKey]);

  const windowTotal: number = useMemo(() => {
    if (!headerMetric.hasActiveSeries) return 0;
    if (isCustomData) {
      return computeCustomWindowTotal(visible, customSeries, stacked, metricAggregation, primaryMetricKey);
    }
    if (metricAggregation === "latest") {
      for (let i = visible.length - 1; i >= 0; i--) {
        if (!visible[i].__syntheticGap) {
          return Number(visible[i].total) || 0;
        }
      }
      return 0;
    }
    return visible.reduce((acc: number, r) => acc + (r.total || 0), 0);
  }, [headerMetric.hasActiveSeries, visible, isCustomData, customSeries, stacked, metricAggregation, primaryMetricKey]);

  const hasNegative = useMemo(
    () =>
      visible.some(
        (r) =>
          stacked.some((s) => (Number(r[s.key]) || 0) < 0) ||
          (!isCustomData && (Number(r.total) || 0) < 0),
      ),
    [visible, stacked, isCustomData],
  );

  const ticks = useMemo(() => axisLabels(visible, view, interval), [visible, view, interval]);
  const min = minSpan(interval);

  const reset = () => {
    setType(defaultType);
    setIntervalKind("day");
    setShowBy("source");
    setSrc(new Set(ALL));
    setDst(new Set(ALL));
    setShowSrc(true);
    setShowDst(true);
    setHiddenKeys(new Set());
    setView(defaultView);
  };

  const zoom = (f: number, anchor = 0.5) => setView((v) => zoomView(v, f, anchor, lo, hi, min));
  const pan = (fraction: number) => setView((v) => panView(v, fraction, lo, hi, min));

  // Wheel must be a native non-passive listener on the container so the page doesn't scroll while zooming.
  const containerRef = useRef<HTMLDivElement>(null);
  const plotRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      // Prevent browser default page scrolling while interacting with the chart
      e.preventDefault();
      e.stopPropagation();
      const plotEl = plotRef.current || el;
      const rect = plotEl.getBoundingClientRect();
      const w = rect.width - Y_AXIS_W;
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        const d = e.shiftKey ? e.deltaY : e.deltaX;
        setView((v) => panView(v, d / w, lo, hi, min));
      } else {
        const anchor = Math.min(1, Math.max(0, (e.clientX - rect.left) / w));
        setView((v) => zoomView(v, Math.exp(e.deltaY * 0.0015), anchor, lo, hi, min));
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [lo, hi, min]);

  const drag = useRef<{ x: number; v: View } | null>(null);
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, v: view };
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    const w = e.currentTarget.getBoundingClientRect().width - Y_AXIS_W;
    setView(panView(drag.current.v, -(e.clientX - drag.current.x) / w, lo, hi, min));
  };
  const endDrag = () => { drag.current = null; };

  const onKeyDown = (e: KeyboardEvent) => {
    const actions: Record<string, () => void> = {
      ArrowLeft: () => pan(-0.1), ArrowRight: () => pan(0.1),
      "+": () => zoom(0.8), "=": () => zoom(0.8), "-": () => zoom(1.25), "0": () => setView(defaultView),
    };
    if (actions[e.key]) { e.preventDefault(); actions[e.key](); }
  };

  const changeInterval = (next: Interval) => {
    setIntervalKind(next);
    setView((v) => clampView(v, lo, hi, minSpan(next)));
  };

  return (
    <div
      ref={containerRef}
      style={{ overscrollBehavior: "contain", overscrollBehaviorY: "contain" }}
      className={cn("border border-border bg-background text-foreground overscroll-contain", className)}
    >
      {/* ── Toolbar ── */}
      <div className="flex flex-wrap items-stretch gap-y-3 border-b border-border px-4 py-4 sm:px-6">
        <DateRangeControl
          view={view}
          lo={lo}
          hi={hi}
          defaultView={defaultView}
          onApply={(v) => {
            const clamped = clampView(v, lo, hi, 0);
            setView(clamped);
            if (isSameDay(clamped.from, clamped.to) && interval !== "day") {
              changeInterval("day");
            }
          }}
        />

        {!isCustomData ? (
          <>
            <ToolbarField label="Source" eye={showSrc} onEye={() => setShowSrc((s) => !s)}>
              <ModuleFilter value={src} onChange={setSrc} />
            </ToolbarField>
            <ToolbarField label="Destination" eye={showDst} onEye={() => setShowDst((s) => !s)}>
              <ModuleFilter value={dst} onChange={setDst} />
            </ToolbarField>
            <ToolbarField label="Show by">
              <Choice value={showBy} onChange={(v) => setShowBy(v as ShowBy)} options={{ source: "Source Module", destination: "Destination Module" }} />
            </ToolbarField>
          </>
        ) : (
          <ToolbarField label="Series">
            <span className="font-mono text-sm text-foreground">
              {metricLabel || "Consolidated Ledger Flow"}
            </span>
          </ToolbarField>
        )}

        <ToolbarField label="Interval">
          <Choice value={interval} onChange={(v) => changeInterval(v as Interval)} options={{ day: "Day", week: "Week", month: "Month" }} />
        </ToolbarField>

        <div className="ml-auto flex items-center gap-4">
          <div className="flex border border-border" role="radiogroup" aria-label="Chart type">
            {([
              ["area", ChartArea, "Stacked Area Chart"],
              ["line", ChartSpline, "Line Chart"],
              ["bar", ChartColumnStacked, "Stacked Bar Chart"],
            ] as const).map(([k, Icon, lbl]) => (
              <button
                key={k} type="button" role="radio" aria-checked={type === k} aria-label={lbl} title={lbl}
                onClick={() => setType(k)}
                className={cn(
                  "flex h-10 w-10 items-center justify-center border-l border-border first:border-l-0 transition-colors",
                  type === k ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Icon className="h-4 w-4" />
              </button>
            ))}
          </div>
          <button type="button" onClick={reset} className="font-mono text-sm text-muted-foreground hover:text-foreground">Reset</button>
        </div>
      </div>

      {/* ── Legend rows + window total ── */}
      <div className="flex flex-col gap-2 px-4 pt-4 font-mono text-[13px] sm:flex-row sm:items-start sm:px-6">
        <div className="min-w-0 flex-1 space-y-2">
          {!isCustomData ? (
            <>
              {showSrc && <LegendRow icon={<ArrowUp className="h-3.5 w-3.5" />} label="Src" keys={src} chips={type !== "line" && showBy === "source"} />}
              {showDst && <LegendRow icon={<ArrowDown className="h-3.5 w-3.5" />} label="Dst" keys={dst} chips={type !== "line" && showBy === "destination"} />}
            </>
          ) : (
            <div className="flex items-center gap-4 text-muted-foreground">
              <span className="flex shrink-0 items-center gap-1 border-r border-border pr-3">Series</span>
              <span className="flex flex-wrap gap-x-4 gap-y-1">
                {customSeries.map((m) => {
                  const isHidden = hiddenKeys.has(m.key);
                  return (
                    <button
                      key={m.key}
                      type="button"
                      onClick={() => {
                        if (customSeries.length <= 1) return;
                        setHiddenKeys((prev) => {
                          const next = new Set(prev);
                          if (next.has(m.key)) {
                            next.delete(m.key);
                          } else {
                            next.add(m.key);
                          }
                          return next;
                        });
                      }}
                      className={cn(
                        "flex items-center gap-1.5 transition-all font-mono text-xs cursor-pointer",
                        isHidden ? "opacity-30 line-through text-muted-foreground" : "text-foreground hover:opacity-80"
                      )}
                    >
                      <span
                        className="h-2.5 w-2.5"
                        style={{ background: type === "line" && customSeries.length === 1 ? "var(--foreground)" : m.color }}
                      />
                      {m.name}
                    </button>
                  );
                })}
              </span>
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-3 whitespace-nowrap">
          <span className="text-muted-foreground">{headerMetric.label}</span>
          <span className="h-4 w-px bg-border" />
          <span className="font-medium">
            {headerMetric.hasActiveSeries
              ? `${formatCurrencyValue(windowTotal, currencyPrefix)}${valueSuffix || ""}`
              : "—"}
          </span>
        </div>
      </div>

      {/* ── Plot (wheel = zoom, drag = pan, shift+wheel = pan, dbl-click = reset) ── */}
      <div
        ref={plotRef}
        tabIndex={0}
        role="application"
        aria-label="Interactive chart. Scroll to zoom, drag or use arrow keys to move through time, plus and minus keys to zoom, 0 to reset."
        onKeyDown={onKeyDown}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={() => setView(defaultView)}
        style={{ overscrollBehavior: "contain", overscrollBehaviorY: "contain" }}
        className="h-[420px] cursor-grab touch-none select-none overscroll-contain px-2 pt-4 outline-none focus-visible:ring-1 focus-visible:ring-ring active:cursor-grabbing sm:px-4"
      >
        {!headerMetric.hasActiveSeries ? (
          <div className="flex h-full items-center justify-center font-mono text-xs text-muted-foreground">
            No active series selected. Toggle a series above to display chart data.
          </div>
        ) : (
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart
            data={visible}
            stackOffset={type === "bar" && (isCashFlow || hasNegative) ? "sign" : "none"}
            margin={{ top: 8, right: 24, bottom: 16, left: 24 }}
            barCategoryGap={visible.length > 60 ? 1 : "20%"}
          >
            <CartesianGrid stroke="var(--border)" strokeDasharray="2 4" vertical={false} />
            <XAxis
              dataKey="t"
              interval={0}
              tickLine={false}
              axisLine={false}
              tickMargin={12}
              height={36}
              tick={(props: any) => {
                const { x, y, payload } = props;
                const text = ticks.get(payload?.value);
                if (!text) return null;
                const containerW = plotRef.current?.clientWidth || 800;
                const isNearLeft = x < 48;
                const isNearRight = x > containerW - Y_AXIS_W - 48;
                const textAnchor = isNearLeft ? "start" : isNearRight ? "end" : "middle";
                const dx = isNearLeft ? 4 : isNearRight ? -4 : 0;
                return (
                  <text
                    x={x + dx}
                    y={y + 12}
                    textAnchor={textAnchor}
                    fill="var(--muted-foreground)"
                    fontSize={12}
                    fontFamily="var(--font-roboto-mono)"
                  >
                    {text}
                  </text>
                );
              }}
            />
            <YAxis
              orientation="right" width={Y_AXIS_W} tickLine={false} axisLine={false} tickCount={7}
              allowDecimals={currencyPrefix !== ""}
              tick={{ fill: "var(--muted-foreground)", fontSize: 12, fontFamily: "var(--font-roboto-mono)" }}
              tickFormatter={(v: number) => compact.format(v)}
            />
            {(hasNegative || isCashFlow) && (
              <ReferenceLine y={0} stroke="var(--border)" strokeWidth={1} />
            )}
            <Tooltip
              isAnimationActive={false}
              cursor={type === "line" ? { stroke: "var(--muted-foreground)", strokeWidth: 1 } : { fill: "var(--muted)", opacity: 0.4 }}
              content={({ active, payload }) => active && payload?.length
                ? <FlowTooltip row={payload[0].payload} interval={interval} series={stacked} showBy={showBy} isCustomData={isCustomData} isCashFlow={isCashFlow} currencyPrefix={currencyPrefix} /> : null}
            />
            {type === "bar" && (
              stacked.map((m) => (
                <Bar
                  key={m.key}
                  dataKey={m.key}
                  name={m.name}
                  stackId="s"
                  fill={m.color}
                  isAnimationActive={false}
                  maxBarSize={120}
                />
              ))
            )}
            {type === "area" && (
              isCashFlow ? (
                stacked.map((m) => (
                  <Area
                    key={m.key}
                    dataKey={m.key}
                    name={m.name}
                    baseValue={0}
                    type="linear"
                    stroke={m.color}
                    fill={m.color}
                    fillOpacity={m.key === "outflow" ? 0.14 : m.key === "net" ? 0.14 : 0.16}
                    strokeWidth={1.75}
                    isAnimationActive={false}
                    dot={visible.length <= 16 ? { r: 3.5, fill: m.color, stroke: "var(--background)", strokeWidth: 1.5 } : false}
                    activeDot={{ r: 4.5, fill: "var(--background)", stroke: m.color, strokeWidth: 2 }}
                  />
                ))
              ) : (
                stacked.map((m) => (
                  <Area
                    key={m.key}
                    dataKey={m.key}
                    stackId="s"
                    type="linear"
                    stroke={m.color}
                    fill={m.color}
                    fillOpacity={0.28}
                    strokeWidth={1.5}
                    isAnimationActive={false}
                    dot={visible.length <= 16 ? { r: 3.5, fill: m.color, stroke: "var(--background)", strokeWidth: 1.5 } : false}
                  />
                ))
              )
            )}
            {type === "line" && (
              isCustomData && stacked.length > 1 ? (
                stacked.map((m) => (
                  <Line
                    key={m.key}
                    dataKey={m.key}
                    name={m.name}
                    type="linear"
                    stroke={m.color}
                    strokeWidth={1.5}
                    dot={visible.length <= 16 ? { r: 3.5, fill: m.color, stroke: "var(--background)", strokeWidth: 1.5 } : false}
                    activeDot={{ r: 4.5, fill: "var(--background)", stroke: m.color }}
                    isAnimationActive={false}
                  />
                ))
              ) : (
                <Line
                  dataKey={isCustomData && stacked.length === 1 ? stacked[0].key : "total"}
                  name={isCustomData && stacked.length === 1 ? stacked[0].name : metricLabel || "Total"}
                  type="linear"
                  stroke="var(--foreground)"
                  strokeWidth={1.5}
                  dot={visible.length <= 16 ? { r: 3.5, fill: "var(--foreground)", stroke: "var(--background)", strokeWidth: 1.5 } : false}
                  activeDot={{ r: 4.5, fill: "var(--background)", stroke: "var(--foreground)" }}
                  isAnimationActive={false}
                />
              )
            )}
          </ComposedChart>
        </ResponsiveContainer>
        )}
      </div>

      {/* ── Stock-style navigation: buttons + overview navigator ── */}
      <div className="flex flex-wrap items-center gap-3 border-t border-border px-4 py-3 sm:px-6">
        <div className="flex border border-border">
          <NavButton label="Jump to start" onClick={() => setView((v) => clampView({ from: lo, to: lo + v.to - v.from }, lo, hi, min))}><ChevronsRight className="h-4 w-4 rotate-180" /></NavButton>
          <NavButton label="Move to the past" onClick={() => pan(-0.25)}><ChevronLeft className="h-4 w-4" /></NavButton>
          <NavButton label="Zoom out" onClick={() => zoom(1.5)}><ZoomOut className="h-4 w-4" /></NavButton>
          <NavButton label="Zoom in" onClick={() => zoom(1 / 1.5)}><ZoomIn className="h-4 w-4" /></NavButton>
          <NavButton label="Move to the future" onClick={() => pan(0.25)}><ChevronRight className="h-4 w-4" /></NavButton>
          <NavButton label="Jump to latest" onClick={() => setView((v) => clampView({ from: hi - (v.to - v.from), to: hi }, lo, hi, min))}><ChevronsRight className="h-4 w-4" /></NavButton>
        </div>
        <p className="font-mono text-[11px] text-muted-foreground">
          Scroll to zoom · drag or ←/→ to move · Shift+scroll to pan · double-click to reset
        </p>
      </div>
      <Navigator rows={rows} view={view} lo={lo} hi={hi} dataKey={isCashFlow ? "navActivity" : "total"} onChange={(v) => setView(clampView(v, lo, hi, min))} />
    </div>
  );
}

/** Pick calendar-aligned tick labels for the visible window respecting the active Day/Week/Month interval. */
export function axisLabels(rows: { t: number }[], view: View, interval: Interval = "day"): Map<number, string> {
  if (!rows.length) return new Map();
  const span = Math.max(DAY_MS, view.to - view.from);
  const unit: Interval =
    interval === "month"
      ? "month"
      : interval === "week"
      ? "week"
      : span > 120 * DAY_MS
      ? "month"
      : span > 21 * DAY_MS
      ? "week"
      : "day";
  const fmt = unit === "month" ? "MMM ''yy" : "d MMM";

  // Filter candidates to strictly visible points
  const visibleRows = rows.filter((r) => r.t >= view.from && r.t <= view.to);
  const source = visibleRows.length > 0 ? visibleRows : rows;

  if (source.length === 1) {
    const singleMap = new Map<number, string>();
    singleMap.set(source[0].t, interval === "month" ? format(source[0].t, "MMM yyyy") : format(source[0].t, "d MMM yyyy"));
    return singleMap;
  }

  const candidates: { t: number }[] = [];
  if (interval === "month" && source.length <= 12) {
    candidates.push(...source);
  } else {
    for (let i = 0; i < source.length; i++) {
      const r = source[i];
      if (i === 0 || i === source.length - 1) {
        candidates.push(r);
        continue;
      }
      const prev = new Date(source[i - 1].t), cur = new Date(r.t);
      if (unit === "month" && (prev.getMonth() !== cur.getMonth() || prev.getFullYear() !== cur.getFullYear())) {
        candidates.push(r);
      } else if (unit === "week" && startOfWeek(prev).getTime() !== startOfWeek(cur).getTime()) {
        candidates.push(r);
      } else if (unit === "day") {
        candidates.push(r);
      }
    }
  }

  // If calendar boundaries gave too few ticks, supplement with intermediate points from source
  if (candidates.length < 4 && source.length >= 4) {
    const step = Math.floor(source.length / 4);
    for (let i = step; i < source.length - 1; i += step) {
      if (!candidates.some((c) => c.t === source[i].t)) {
        candidates.push(source[i]);
      }
    }
    candidates.sort((a, b) => a.t - b.t);
  }

  if (!candidates.length) return new Map();

  // Enforce minimum time distance between labels so text never collides
  const minGapMs = span * (interval === "month" ? 0.05 : interval === "week" ? 0.09 : 0.12);
  const picked: { t: number }[] = [];

  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    if (picked.length === 0) {
      picked.push(cand);
    } else {
      const last = picked[picked.length - 1];
      if (cand.t - last.t >= minGapMs) {
        picked.push(cand);
      }
    }
  }

  // Ensure the latest candidate is shown cleanly without colliding with any preceding tick
  const lastCandidate = candidates[candidates.length - 1];
  if (picked.length > 0 && lastCandidate.t !== picked[picked.length - 1].t) {
    const lastPicked = picked[picked.length - 1];
    if (lastCandidate.t - lastPicked.t >= minGapMs) {
      picked.push(lastCandidate);
    } else if (picked.length === 1 || lastCandidate.t - picked[picked.length - 2].t >= minGapMs) {
      picked[picked.length - 1] = lastCandidate;
    }
  }

  const result = new Map<number, string>();
  for (const p of picked) {
    result.set(p.t, format(p.t, fmt));
  }
  return result;
}

function FlowTooltip({ row, interval, series, showBy, isCustomData, isCashFlow, currencyPrefix = "₹" }: {
  row: Record<string, number>; interval: Interval; series: readonly { key: string; name: string; color: string }[]; showBy: ShowBy; isCustomData?: boolean; isCashFlow?: boolean; currencyPrefix?: string;
}) {
  const label =
    interval === "month"
      ? format(row.t, "MMMM yyyy")
      : interval === "week"
      ? `${format(row.t, "d MMM")} – ${format(endOfWeek(row.t), "d MMM yyyy")}`
      : format(row.t, "d MMMM yyyy");
  return (
    <div className="min-w-[240px] border border-border bg-card px-4 py-3 font-mono text-[13px] text-card-foreground">
      <p className="mb-2 text-muted-foreground">{label}</p>
      {!isCashFlow && (
        <div className="flex justify-between gap-6">
          <span className="flex items-center gap-2 text-muted-foreground"><span className="h-2.5 w-2.5 bg-foreground" />Total:</span>
          <span className="tabular-nums">{formatCurrencyValue(Number(row.total) || 0, currencyPrefix)}</span>
        </div>
      )}
      {!isCustomData && <p className="mb-1 mt-2">{showBy === "source" ? "Source modules:" : "Destination modules:"}</p>}
      <ul className="mt-2 space-y-1">
        {series.map((m) => (
          <li key={m.key} className="flex justify-between gap-6">
            <span className="flex items-center gap-2 text-muted-foreground"><span className="h-2.5 w-2.5" style={{ background: m.color }} />{m.name}:</span>
            <span className="tabular-nums">{row[m.key] !== undefined ? formatCurrencyValue(Number(row[m.key]) || 0, currencyPrefix) : "-"}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function LegendRow({ icon, label, keys, chips }: { icon: ReactNode; label: string; keys: Set<ModuleKey>; chips: boolean }) {
  const mods = FLOW_MODULES.filter((m) => keys.has(m.key));
  return (
    <div className="flex items-start gap-3 text-muted-foreground">
      <span className="flex shrink-0 items-center gap-1 border-r border-border pr-3">{icon}{label}</span>
      {chips ? (
        <span className="flex flex-wrap gap-x-4 gap-y-1">
          {mods.map((m) => <span key={m.key} className="flex items-center gap-1.5"><span className="h-2.5 w-2.5" style={{ background: m.color }} />{m.name}</span>)}
        </span>
      ) : <span>{mods.map((m) => m.name).join(", ")}</span>}
    </div>
  );
}

function ToolbarField({ label, eye, onEye, children }: { label: string; eye?: boolean; onEye?: () => void; children: ReactNode }) {
  return (
    <div className="flex items-start gap-4 border-border px-4 sm:border-l sm:first:border-l-0">
      <div>
        <p className="font-mono text-[12px] text-muted-foreground">{label}</p>
        {children}
      </div>
      {onEye && (
        <button type="button" onClick={onEye} aria-pressed={eye} aria-label={`${eye ? "Hide" : "Show"} ${label} legend`}
          className="mt-0.5 text-muted-foreground hover:text-foreground">
          {eye ? <Eye className="h-4 w-4" /> : <EyeOff className="h-4 w-4" />}
        </button>
      )}
    </div>
  );
}

const valueTrigger = "flex items-center gap-1.5 py-0.5 text-[15px] text-foreground outline-none focus-visible:underline";

function ModuleFilter({ value, onChange }: { value: Set<ModuleKey>; onChange: (s: Set<ModuleKey>) => void }) {
  const label = value.size === ALL.length ? "All Modules" : value.size === 1 ? FLOW_MODULES.find((m) => value.has(m.key))!.name : `${value.size} Modules`;
  const toggle = (k: ModuleKey) => {
    const next = new Set(value);
    if (next.has(k)) next.delete(k); else next.add(k);
    if (next.size) onChange(next); // keep at least one module selected
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger className={valueTrigger}>{label}<ChevronDown className="h-4 w-4" /></DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56 font-mono">
        <DropdownMenuCheckboxItem checked={value.size === ALL.length} onSelect={(e) => e.preventDefault()} onCheckedChange={() => onChange(new Set(ALL))}>
          All Modules
        </DropdownMenuCheckboxItem>
        <DropdownMenuSeparator />
        {FLOW_MODULES.map((m) => (
          <DropdownMenuCheckboxItem key={m.key} checked={value.has(m.key)} onSelect={(e) => e.preventDefault()} onCheckedChange={() => toggle(m.key)}>
            <span className="mr-2 h-2.5 w-2.5" style={{ background: m.color }} />{m.name}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Choice({ value, options, onChange }: { value: string; options: Record<string, string>; onChange: (v: string) => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger className={valueTrigger}>{options[value]}<ChevronDown className="h-4 w-4" /></DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="font-mono">
        <DropdownMenuRadioGroup value={value} onValueChange={onChange}>
          {Object.entries(options).map(([k, l]) => <DropdownMenuRadioItem key={k} value={k}>{l}</DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function NavButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick}
      className="flex h-8 w-8 items-center justify-center border-l border-border text-muted-foreground first:border-l-0 hover:bg-muted hover:text-foreground">
      {children}
    </button>
  );
}

/** Overview strip of the full history with a draggable / resizable window, like a stock-chart navigator. */
function Navigator({ rows, view, lo, hi, dataKey = "total", onChange }: { rows: { t: number; total: number; [key: string]: any }[]; view: View; lo: number; hi: number; dataKey?: string; onChange: (v: View) => void }) {
  const range = hi - lo || 1;
  const left = ((view.from - lo) / range) * 100;
  const width = Math.max(((view.to - view.from) / range) * 100, 0.5);
  const drag = useRef<{ mode: "move" | "l" | "r"; x: number; v: View; w: number } | null>(null);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const mode = (e.target as HTMLElement).dataset.role as "move" | "l" | "r" | undefined;
    e.currentTarget.setPointerCapture(e.pointerId);
    if (!mode) { // clicked the track: centre the window there
      const t = lo + ((e.clientX - rect.left) / rect.width) * range, half = (view.to - view.from) / 2;
      onChange({ from: t - half, to: t + half });
      drag.current = { mode: "move", x: e.clientX, v: { from: t - half, to: t + half }, w: rect.width };
      return;
    }
    drag.current = { mode, x: e.clientX, v: view, w: rect.width };
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const dt = ((e.clientX - d.x) / d.w) * range;
    if (d.mode === "move") onChange({ from: d.v.from + dt, to: d.v.to + dt });
    else if (d.mode === "l") onChange({ from: Math.min(d.v.from + dt, d.v.to), to: d.v.to });
    else onChange({ from: d.v.from, to: Math.max(d.v.to + dt, d.v.from) });
  };
  const end = () => { drag.current = null; };

  return (
    <div className="px-4 pb-4 sm:px-6">
      <div
        style={{ overscrollBehavior: "contain", overscrollBehaviorY: "contain" }}
        className="relative h-12 cursor-pointer touch-none select-none border border-border overscroll-contain"
        onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={end} onPointerCancel={end}
        aria-hidden // keyboard users have the buttons and arrow keys above
      >
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={rows} margin={{ top: 4, right: 0, bottom: 0, left: 0 }}>
            <Area dataKey={dataKey} type="linear" stroke="var(--muted-foreground)" fill="var(--muted-foreground)" fillOpacity={0.15} strokeWidth={1} isAnimationActive={false} />
          </AreaChart>
        </ResponsiveContainer>
        <div data-role="move" className="absolute inset-y-0 cursor-grab border-x border-foreground/60 bg-foreground/10 active:cursor-grabbing" style={{ left: `${left}%`, width: `${width}%` }}>
          <div data-role="l" className="absolute -left-1.5 inset-y-0 w-3 cursor-ew-resize" />
          <div data-role="r" className="absolute -right-1.5 inset-y-0 w-3 cursor-ew-resize" />
        </div>
      </div>
      <div className="mt-1 flex justify-between font-mono text-[11px] text-muted-foreground">
        <span>{format(lo, "MMM yyyy")}</span><span>{format(hi, "MMM yyyy")}</span>
      </div>
    </div>
  );
}

/** Date range button + popover: presets, two-month range calendar, or typed custom dates. */
function DateRangeControl({ view, lo, hi, defaultView, onApply }: { view: View; lo: number; hi: number; defaultView: View; onApply: (v: View) => void }) {
  const [open, setOpen] = useState(false);
  const [preset, setPreset] = useState<string>("Last year");
  const [draft, setDraft] = useState<{ from?: number; to?: number }>(view);
  const [month, setMonth] = useState(() => startOfMonth(view.from));
  const [custom, setCustom] = useState({ from: "", to: "" });

  const openChange = (o: boolean) => {
    if (o) { setDraft(view); setMonth(startOfMonth(view.from)); setCustom({ from: format(view.from, "yyyy-MM-dd"), to: format(view.to, "yyyy-MM-dd") }); }
    setOpen(o);
  };
  const apply = (v: View) => { onApply(v); setOpen(false); };
  const pick = (d: number) => setDraft((r) => (!r.from || r.to !== undefined ? { from: d } : d < r.from ? { from: d, to: r.from } : { from: r.from, to: d }));

  return (
    <Popover open={open} onOpenChange={openChange}>
      <PopoverTrigger className="flex items-center gap-3 pr-4 text-[15px] outline-none">
        <CalendarDays className="h-5 w-5 text-muted-foreground" />
        <span className="border-b border-foreground/60 font-mono">
          {isSameDay(view.from, view.to)
            ? format(view.from, "MMM d, yyyy")
            : `${format(view.from, "MMM d, yyyy")} – ${format(view.to, "MMM d, yyyy")}`}
        </span>
      </PopoverTrigger>
      <PopoverContent align="start" className="flex w-auto max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-none border-border bg-card p-0 font-mono sm:flex-row">
        <ul className="flex shrink-0 overflow-x-auto bg-background/40 sm:block sm:w-48">
          {[...PRESETS.map((p) => p.label), "Custom"].map((label) => (
            <li key={label}>
              <button type="button"
                onClick={() => {
                  setPreset(label);
                  const p = PRESETS.find((x) => x.label === label);
                  if (p) {
                    const r = p.range(hi);
                    setDraft(r);
                    setMonth(startOfMonth(r.to));
                    setCustom({ from: format(r.from, "yyyy-MM-dd"), to: format(r.to, "yyyy-MM-dd") });
                    apply(r); // Immediately apply preset on click
                  }
                }}
                className={cn("flex w-full items-center justify-between whitespace-nowrap px-5 py-3.5 text-left text-sm", preset === label ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground")}>
                {label}{preset === label && <ChevronRight className="ml-3 hidden h-4 w-4 sm:block" />}
              </button>
            </li>
          ))}
        </ul>
        <div className="p-4 sm:p-5">
          {preset === "Custom" ? (
            <div className="w-[min(560px,80vw)] space-y-4">
              <p className="font-sans text-2xl tracking-[-0.05em]">Enter Date Range</p>
              {(["from", "to"] as const).map((k) => (
                <label key={k} className="block space-y-2 text-sm">
                  <span>{k === "from" ? "Start Date" : "End Date"}</span>
                  <input type="date" value={custom[k]} min={format(lo, "yyyy-MM-dd")} max={format(hi, "yyyy-MM-dd")}
                    onChange={(e) => setCustom((c) => ({ ...c, [k]: e.target.value }))}
                    className="block h-12 w-full border-0 bg-muted px-4 text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring dark:[color-scheme:dark]" />
                </label>
              ))}
              <Footer
                onClear={() => setCustom({ from: "", to: "" })}
                onReset={() => setCustom({ from: format(defaultView.from, "yyyy-MM-dd"), to: format(defaultView.to, "yyyy-MM-dd") })}
                doneLabel="Save" disabled={!custom.from || !custom.to || custom.from > custom.to}
                onDone={() => apply({ from: new Date(custom.from + "T00:00").getTime(), to: new Date(custom.to + "T00:00").getTime() })}
              />
            </div>
          ) : (
            <>
              <div className="flex flex-col gap-6 md:flex-row">
                {[month, addMonths(month, 1)].map((m, i) => (
                  <MonthGrid key={i} month={m} draft={draft} lo={lo} hi={hi} onPick={pick}
                    onPrev={i === 0 ? () => setMonth((x) => subMonths(x, 1)) : undefined}
                    onNext={i === 1 ? () => setMonth((x) => addMonths(x, 1)) : undefined} />
                ))}
              </div>
              <Footer
                onClear={() => setDraft({})} onReset={() => { setDraft(defaultView); setPreset("Last year"); }}
                doneLabel="Done" disabled={!draft.from}
                onDone={() => apply({ from: draft.from!, to: draft.to ?? draft.from! })}
              />
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function Footer({ onClear, onReset, onDone, doneLabel, disabled }: { onClear: () => void; onReset: () => void; onDone: () => void; doneLabel: string; disabled: boolean }) {
  return (
    <div className="mt-4 flex items-center text-sm">
      <button type="button" onClick={onClear} className="px-3 py-2 text-muted-foreground hover:text-foreground">Clear</button>
      <button type="button" onClick={onReset} className="ml-auto px-3 py-2 text-muted-foreground hover:text-foreground">Reset</button>
      <button type="button" onClick={onDone} disabled={disabled} className="ml-2 bg-foreground px-4 py-2.5 font-medium text-background disabled:opacity-40">{doneLabel}</button>
    </div>
  );
}

export interface MonthGridDayState {
  inMonth: boolean;
  isToday: boolean;
  isEdge: boolean;
  isInRange: boolean;
  isDisabled: boolean;
}

/** Keep each calendar cell scoped strictly to its own month so a date never appears or highlights twice across dual calendars. */
export function resolveMonthGridDayState(
  day: Date,
  month: Date,
  draft: { from?: number; to?: number },
  lo: number,
  hi: number,
): MonthGridDayState {
  if (!isSameMonth(day, month)) {
    return {
      inMonth: false,
      isToday: false,
      isEdge: false,
      isInRange: false,
      isDisabled: true,
    };
  }
  const t = startOfDay(day).getTime();
  const fromDay = draft.from !== undefined ? startOfDay(draft.from).getTime() : undefined;
  const toRaw = draft.to ?? draft.from;
  const toDay = toRaw !== undefined ? startOfDay(toRaw).getTime() : undefined;
  const loDay = startOfDay(lo).getTime();
  const hiDay = startOfDay(hi).getTime();

  const isEdge =
    (fromDay !== undefined && isSameDay(t, fromDay)) ||
    (toDay !== undefined && isSameDay(t, toDay));
  const isInRange =
    fromDay !== undefined &&
    toDay !== undefined &&
    !isEdge &&
    t > Math.min(fromDay, toDay) &&
    t < Math.max(fromDay, toDay);

  return {
    inMonth: true,
    isToday: isToday(day),
    isEdge,
    isInRange,
    isDisabled: t < loDay || t > hiDay,
  };
}

function MonthGrid({ month, draft, lo, hi, onPick, onPrev, onNext }: {
  month: Date; draft: { from?: number; to?: number }; lo: number; hi: number; onPick: (t: number) => void; onPrev?: () => void; onNext?: () => void;
}) {
  const days = eachDayOfInterval({ start: startOfWeek(startOfMonth(month)), end: endOfWeek(endOfMonth(month)) });
  return (
    <div className="w-[300px]">
      <div className="mb-3 flex h-9 items-center">
        {onPrev ? <NavButton label="Previous month" onClick={onPrev}><ChevronLeft className="h-4 w-4" /></NavButton> : <span className="w-8" />}
        <p className="flex-1 text-center text-sm font-medium">{format(month, "MMMM   yyyy")}</p>
        {onNext ? <NavButton label="Next month" onClick={onNext}><ChevronRight className="h-4 w-4" /></NavButton> : <span className="w-8" />}
      </div>
      <div className="grid grid-cols-7 text-center text-xs text-muted-foreground">
        {["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"].map((d) => <span key={d} className="py-2">{d}</span>)}
      </div>
      <div className="grid grid-cols-7 gap-y-1 text-center text-sm">
        {days.map((d) => {
          const t = startOfDay(d).getTime();
          const state = resolveMonthGridDayState(d, month, draft, lo, hi);
          if (!state.inMonth) {
            return <span key={t} aria-hidden="true" className="h-10" />;
          }
          return (
            <button key={t} type="button" disabled={state.isDisabled} onClick={() => onPick(t)}
              className={cn(
                "h-10 relative disabled:cursor-not-allowed disabled:opacity-30",
                state.isInRange && "bg-muted",
                state.isToday && !state.isEdge && "border border-purple-500 font-bold text-purple-400",
                state.isEdge ? "bg-foreground text-background" : "hover:bg-muted",
              )}>
              {format(d, "d")}
              {state.isToday && !state.isEdge && (
                <span className="absolute bottom-1 left-1/2 -translate-x-1/2 w-1 h-1 rounded-full bg-purple-500" />
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
