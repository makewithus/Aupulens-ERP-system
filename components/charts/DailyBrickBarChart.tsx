"use client";

import React, { useEffect, useRef, useState, useMemo, useCallback } from "react";
import { cn } from "@/lib/utils";
import { Calendar } from "lucide-react";
import { useThemeStore } from "@/store/themeStore";
import { axisLabel, bucketFlowSeries, historySpanDays, nearestIndex, presetAvailable, presetStartIndex, timeSlots, TIMEFRAMES, type Timeframe } from "@/lib/charts/timeRange";

export interface DailyDataPoint {
  date?: string | Date;
  value?: number;
  label?: string;
  secondaryValue?: number;
  category?: string;
  [key: string]: any;
}

export interface DailyBrickBarChartProps {
  data?: any[];
  dateKey?: string;
  valueKey?: string;
  height?: number | string;
  title?: string;
  subtitle?: string;
  /** Shown when there are no records (A-08): the chart never draws zero-value days for an empty array. */
  emptyMessage?: string;
  /** The data is being fetched: shows a loading state over the chart area (toolbar and theme unchanged). */
  loading?: boolean;
  /** The data couldn't be loaded: shows this message instead of the chart (never an empty or zero chart). */
  error?: string | null;
  metricLabel?: string;
  yAxisFormatter?: (value: number) => string;
  tooltipValueFormatter?: (value: number) => string;
  showYAxis?: boolean;
  showXAxis?: boolean;
  showToolbar?: boolean;
  isDark?: boolean;
  brickHeight?: number;
  brickGap?: number;
  className?: string;
  seedDemonstration?: boolean;
  onHover?: (point: DailyDataPoint | null) => void;
  /**
   * Opt-in D/W/M/Q/Y buttons that SUM the bars per day/week/month/quarter/year. Set it only on flow series
   * (amount or count per period), never on balances or cumulative series.
   */
  flowTimeframes?: boolean;
  year?: number;
  initialDays?: number;
  colorTheme?: "purple" | "brand-purple" | "white" | "silver-mono" | "emerald" | "violet" | "blue" | "amber";
}

// ── Seeded PRNG for authentic deterministic generation ──
function createRng(seed = 42) {
  let s = seed;
  return function () {
    s = (s * 16807 + 0) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

// ── Realistic 730-day (2-year) seed data matching the reference image ──
export function generate365DailyData(
  year: number = 2026,
  options: {
    base?: number;
    variance?: number;
    seed?: number;
    totalDays?: number;
  } = {}
): DailyDataPoint[] {
  const { base = 18000, variance = 8000, seed = 1337, totalDays = 730 } = options;

  const rng = createRng(seed);
  const result: DailyDataPoint[] = [];

  const today = new Date();
  const endDate = today.getFullYear() === year ? today : new Date(year, today.getMonth(), today.getDate());
  const startDate = new Date(endDate);
  startDate.setDate(endDate.getDate() - (totalDays - 1));

  for (let d = 0; d < totalDays; d++) {
    const curDate = new Date(startDate);
    curDate.setDate(startDate.getDate() + d);

    let val = base + rng() * variance;

    // Seasonal oscillations over time
    const dayOfYear = d % 365;

    // Early Jan mini-spike (day ~10-18)
    if (dayOfYear >= 10 && dayOfYear <= 18) {
      const p = 1 - Math.abs(dayOfYear - 14) / 5;
      val += Math.max(0, p) * 35000 * (0.7 + rng() * 0.5);
    }

    // February mid oscillation
    if (dayOfYear >= 40 && dayOfYear <= 55) {
      val += (rng() - 0.2) * 16000;
    }

    // Huge March peak (day ~68-82) matching the reference spike
    if (dayOfYear >= 66 && dayOfYear <= 82) {
      const p = 1 - Math.abs(dayOfYear - 73) / 8;
      val += Math.max(0, p) * 145000 * (0.8 + rng() * 0.4);
    }

    if (dayOfYear >= 83 && dayOfYear <= 95) val += rng() * 22000;
    if (dayOfYear >= 100 && dayOfYear <= 125 && dayOfYear % 6 === 0) val += 18000 * rng();
    if (dayOfYear >= 135 && dayOfYear <= 175) val += Math.sin(dayOfYear * 0.3) * 6000 + rng() * 12000;
    if (dayOfYear >= 190 && dayOfYear <= 202) {
      const p = 1 - Math.abs(dayOfYear - 196) / 6;
      val += Math.max(0, p) * 38000 * (0.7 + rng() * 0.5);
    }
    if (dayOfYear >= 220 && dayOfYear <= 240) val += rng() * 19000;
    if (dayOfYear >= 250 && dayOfYear <= 290) {
      val += 12000 + rng() * 24000;
      if (dayOfYear === 268 || dayOfYear === 282) val += 32000 * rng();
    }
    if (dayOfYear >= 310 && dayOfYear <= 330) val += 15000 + rng() * 32000;
    if (dayOfYear >= 340 && dayOfYear <= 360) val += rng() * 26000;

    val = Math.max(2500, Math.round(val));

    result.push({
      date: curDate.toISOString().split("T")[0],
      value: val,
      label: curDate.toLocaleDateString("en-IN", {
        month: "short",
        day: "numeric",
        year: "numeric",
      }),
    });
  }

  return result;
}

export function generateZeroDailyData(totalDays = 90): DailyDataPoint[] {
  const result: DailyDataPoint[] = [];
  const today = new Date();
  const startDate = new Date(today);
  startDate.setDate(today.getDate() - (totalDays - 1));

  for (let d = 0; d < totalDays; d++) {
    const curDate = new Date(startDate);
    curDate.setDate(startDate.getDate() + d);
    result.push({
      date: curDate.toISOString().split("T")[0],
      value: 0,
      label: curDate.toLocaleDateString("en-IN", {
        month: "short",
        day: "numeric",
        year: "numeric",
      }),
    });
  }
  return result;
}

function defaultFmtY(v: number): string {
  if (v >= 10000000) return "₹" + (v / 10000000).toFixed(1) + "Cr";
  if (v >= 100000) return "₹" + (v / 100000).toFixed(0) + "L";
  if (v >= 1000) return "₹" + (v / 1000).toFixed(0) + "K";
  return "₹" + v.toString();
}

function defaultFmtTooltip(v: number): string {
  return "₹" + v.toLocaleString("en-IN");
}

const PRESET_DAYS = [
  { label: "7D", days: 7 },
  { label: "14D", days: 14 },
  { label: "30D", days: 30 },
  { label: "90D", days: 90 },
  { label: "180D", days: 180 },
  { label: "1Y", days: 365 },
  { label: "ALL", days: 730 },
];

export function DailyBrickBarChart({
  data,
  dateKey = "date",
  valueKey = "value",
  height = 320,
  title,
  subtitle,
  metricLabel = "Volume",
  yAxisFormatter = defaultFmtY,
  tooltipValueFormatter = defaultFmtTooltip,
  showYAxis = true,
  showXAxis = true,
  showToolbar = true,
  isDark: propIsDark,
  brickHeight = 3.5,
  brickGap = 1.2,
  className,
  seedDemonstration = false,
  onHover,
  year = 2026,
  initialDays = 90,
  colorTheme = "purple",
  flowTimeframes = false,
  emptyMessage = "No data for this period yet",
  loading = false,
  error = null,
}: DailyBrickBarChartProps) {
  const storeTheme = useThemeStore((state) => state.theme);
  const isDark = propIsDark !== undefined ? propIsDark : storeTheme !== "light";
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  // Normalize incoming chart data
  const baseData = useMemo<DailyDataPoint[]>(() => {
    if (data && Array.isArray(data)) {
      // No records: an empty series and the empty state, never invented zero-value days (A-08).
      if (data.length === 0) return [];
      return data.map((item, idx) => {
        const rawDate = item[dateKey] || item.date;
        let dStr = "";
        if (rawDate instanceof Date) {
          dStr = rawDate.toISOString().split("T")[0];
        } else if (typeof rawDate === "string") {
          dStr = rawDate.split("T")[0];
        } else {
          dStr = `Day ${idx + 1}`;
        }

        const val = Number(item[valueKey] ?? item.value ?? item.count ?? item.amount ?? 0);
        return {
          ...item,
          date: dStr,
          value: isNaN(val) ? 0 : val,
          label: item.label || dStr,
        };
      });
    }

    if (seedDemonstration) {
      return generate365DailyData(year);
    }

    return [];
  }, [data, dateKey, valueKey, seedDemonstration, year]);

  const [timeframe, setTimeframe] = useState<Timeframe | null>(null);
  // Grouping applies to real records only (never to the empty-state placeholder days).
  const pointsFor = useCallback((tf: Timeframe | null): DailyDataPoint[] => {
    if (!flowTimeframes || !tf || !data?.length) return baseData;
    const buckets = bucketFlowSeries(baseData as { date?: unknown; value: number }[], tf);
    return buckets ? buckets.map((b) => ({ ...b, bucketed: true })) : baseData;
  }, [baseData, data, flowTimeframes]);
  const chartData = useMemo(() => pointsFor(timeframe), [pointsFor, timeframe]);
  // Presets count calendar days back from the last bar, not bars (A-06).
  const spanDays = useMemo(() => historySpanDays(chartData), [chartData]);
  const initialPresetLabel = PRESET_DAYS.find((preset) => preset.days === initialDays)?.label ?? "CUSTOM";

  // View window within chartData: [startIdx, endIdx]
  // Default to the last initialDays so the user can immediately zoom IN or zoom OUT
  const [viewRange, setViewRange] = useState<[number, number]>(() => [presetStartIndex(chartData, initialDays), chartData.length]);
  const [activePreset, setActivePreset] = useState<string>(initialPresetLabel);
  const [customDaysInput, setCustomDaysInput] = useState<string>("");

  // Keep viewRange valid if chartData changes
  useEffect(() => {
    setViewRange(([s, e]) => {
      const total = chartData.length;
      if (e > total || s < 0) {
        return [presetStartIndex(chartData, initialDays), total];
      }
      return [s, e];
    });
  }, [chartData, initialDays]);

  const handleSelectTimeframe = (tf: Timeframe) => {
    // Clicking the active grouping again returns to the original bars.
    const next = timeframe === tf ? null : tf;
    setTimeframe(next);
    // The bar count changes with the grouping: show the whole series.
    setViewRange([0, pointsFor(next).length]);
    setActivePreset("ALL");
  };

  const viewRangeRef = useRef<[number, number]>(viewRange);
  const rafIdRef = useRef<number | null>(null);

  useEffect(() => {
    viewRangeRef.current = viewRange;
  }, [viewRange]);

  // Sliced visible data for current zoom/pan window
  const [startIdx, endIdx] = viewRange;
  const visibleData = useMemo(() => {
    const s = Math.max(0, Math.min(startIdx, chartData.length - 1));
    const e = Math.max(s + 1, Math.min(endIdx, chartData.length));
    return chartData.slice(s, e);
  }, [chartData, startIdx, endIdx]);
  const visibleSlots = useMemo(() => timeSlots(visibleData), [visibleData]);

  // Drag-panning state
  const isDraggingRef = useRef(false);
  const dragStartXRef = useRef(0);
  const dragStartRangeRef = useRef<[number, number]>([0, 0]);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const [tooltipState, setTooltipState] = useState<{
    visible: boolean;
    x: number;
    y: number;
    point: DailyDataPoint | null;
  }>({
    visible: false,
    x: 0,
    y: 0,
    point: null,
  });

  // ERP Color System Definitions (Theme-aware, enterprise styling with brand colors)
  const themeColors = useMemo(() => {
    switch (colorTheme) {
      case "purple":
      case "brand-purple":
      case "violet":
        if (isDark) {
          return {
            primaryBrick: "#a855f7",
            secondaryBrick: "#6b21a8",
            accentBrick: "#d8b4fe",
            hoverGlow: "#f5d0fe",
            borderBadge: "rgba(168, 85, 247, 0.4)",
            textBadge: "#c084fc",
            btnActive: "bg-purple-500/25 text-purple-200 border-purple-400/50 shadow-sm",
            btnApply: "bg-purple-500/25 text-purple-200 border-purple-400/50 hover:bg-purple-500/35",
          };
        } else {
          return {
            primaryBrick: "#9333ea",
            secondaryBrick: "#c084fc",
            accentBrick: "#6b21a8",
            hoverGlow: "#581c87",
            borderBadge: "rgba(147, 51, 234, 0.3)",
            textBadge: "#7c3aed",
            btnActive: "bg-purple-600 text-white border-purple-700 shadow-sm",
            btnApply: "bg-purple-600 text-white hover:bg-purple-700 border-purple-700",
          };
        }
      case "emerald":
        if (isDark) {
          return {
            primaryBrick: "#10b981",
            secondaryBrick: "#047857",
            accentBrick: "#34d399",
            hoverGlow: "#6ee7b7",
            borderBadge: "rgba(16, 185, 129, 0.3)",
            textBadge: "#10b981",
            btnActive: "bg-emerald-500/20 text-emerald-400 border-emerald-500/40",
            btnApply: "bg-emerald-500/20 text-emerald-400 border-emerald-500/40 hover:bg-emerald-500/30",
          };
        } else {
          return {
            primaryBrick: "#059669",
            secondaryBrick: "#34d399",
            accentBrick: "#065f46",
            hoverGlow: "#047857",
            borderBadge: "rgba(16, 185, 129, 0.3)",
            textBadge: "#059669",
            btnActive: "bg-emerald-600 text-white border-emerald-700 shadow-sm",
            btnApply: "bg-emerald-600 text-white hover:bg-emerald-700 border-emerald-700",
          };
        }
      case "blue":
        if (isDark) {
          return {
            primaryBrick: "#3b82f6",
            secondaryBrick: "#1d4ed8",
            accentBrick: "#60a5fa",
            hoverGlow: "#93c5fd",
            borderBadge: "rgba(59, 130, 246, 0.3)",
            textBadge: "#3b82f6",
            btnActive: "bg-blue-500/20 text-blue-400 border-blue-500/40",
            btnApply: "bg-blue-500/20 text-blue-400 border-blue-500/40 hover:bg-blue-500/30",
          };
        } else {
          return {
            primaryBrick: "#2563eb",
            secondaryBrick: "#60a5fa",
            accentBrick: "#1e40af",
            hoverGlow: "#1d4ed8",
            borderBadge: "rgba(37, 99, 235, 0.3)",
            textBadge: "#2563eb",
            btnActive: "bg-blue-600 text-white border-blue-700 shadow-sm",
            btnApply: "bg-blue-600 text-white hover:bg-blue-700 border-blue-700",
          };
        }
      case "amber":
        if (isDark) {
          return {
            primaryBrick: "#f59e0b",
            secondaryBrick: "#b45309",
            accentBrick: "#fbbf24",
            hoverGlow: "#fde68a",
            borderBadge: "rgba(245, 158, 11, 0.3)",
            textBadge: "#f59e0b",
            btnActive: "bg-amber-400/20 text-amber-400 border-amber-400/40",
            btnApply: "bg-amber-400/20 text-amber-400 border-amber-400/40 hover:bg-amber-400/30",
          };
        } else {
          return {
            primaryBrick: "#d97706",
            secondaryBrick: "#fbbf24",
            accentBrick: "#92400e",
            hoverGlow: "#b45309",
            borderBadge: "rgba(217, 119, 6, 0.3)",
            textBadge: "#d97706",
            btnActive: "bg-amber-600 text-white border-amber-700 shadow-sm",
            btnApply: "bg-amber-600 text-white hover:bg-amber-700 border-amber-700",
          };
        }
      case "white":
      case "silver-mono":
      default:
        if (isDark) {
          return {
            primaryBrick: "#e4e4e7",
            secondaryBrick: "#71717a",
            accentBrick: "#ffffff",
            hoverGlow: "#ffffff",
            borderBadge: "rgba(255, 255, 255, 0.35)",
            textBadge: "#ffffff",
            btnActive: "bg-white/20 text-white border-white/50 shadow-sm",
            btnApply: "bg-white/15 text-white border-white/40 hover:bg-white/25",
          };
        } else {
          return {
            primaryBrick: "#334155",
            secondaryBrick: "#94a3b8",
            accentBrick: "#0f172a",
            hoverGlow: "#0f172a",
            borderBadge: "rgba(15, 23, 42, 0.3)",
            textBadge: "#0f172a",
            btnActive: "bg-slate-900 text-white border-slate-900 shadow-sm",
            btnApply: "bg-slate-900 text-white hover:bg-slate-800 border-slate-900",
          };
        }
    }
  }, [colorTheme, isDark]);

  // Scale calculations for visible data
  const { maxVal, yMax, yTicks } = useMemo(() => {
    const vals = visibleData.map((d) => d.value ?? 0);
    const max = Math.max(...vals, 10);
    const magnitude = Math.pow(10, Math.floor(Math.log10(max)));
    const roundStep = magnitude * (max / magnitude > 5 ? 2 : 1) || 1000;
    const ceiling = Math.ceil(max / roundStep) * roundStep;

    const ticks: number[] = [];
    const step = ceiling / 4;
    for (let v = 0; v <= ceiling; v += step) {
      ticks.push(Math.round(v));
    }

    return { maxVal: max, yMax: ceiling, yTicks: ticks };
  }, [visibleData]);

  // Main canvas render routine
  const renderChart = useCallback(
    (highlightIdx?: number) => {
      const canvas = canvasRef.current;
      const container = containerRef.current;
      if (!canvas || !container) return;
      if (visibleData.length === 0) {
        canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
        return;
      }

      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const dpr = window.devicePixelRatio || 1;
      const rect = container.getBoundingClientRect();
      const W = rect.width;
      const H = rect.height;

      if (W === 0 || H === 0) return;

      canvas.width = W * dpr;
      canvas.height = H * dpr;
      canvas.style.width = W + "px";
      canvas.style.height = H + "px";

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);

      const PAD = {
        top: 28,
        right: showYAxis ? 56 : 18,
        bottom: showXAxis ? 34 : 10,
        left: 20,
      };

      const cL = PAD.left;
      const cR = W - PAD.right;
      const cT = PAD.top;
      const cB = H - PAD.bottom;
      const cW = Math.max(10, cR - cL);
      const cH = Math.max(10, cB - cT);

      // ── 1. Gridlines and Y-axis labels ──
      if (showYAxis) {
        ctx.font = '10px "Roboto Mono", monospace';
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";

        yTicks.forEach((tickVal) => {
          const y = cB - (tickVal / yMax) * cH;

          ctx.strokeStyle = isDark ? "rgba(255, 255, 255, 0.08)" : "rgba(15, 23, 42, 0.09)";
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(cL, Math.round(y) + 0.5);
          ctx.lineTo(cR, Math.round(y) + 0.5);
          ctx.stroke();

          ctx.fillStyle = isDark ? "#94a3b8" : "#334155";
          ctx.fillText(yAxisFormatter(tickVal), cR + 8, y);
        });
      }

      // ── 2. X-axis Baseline ──
      ctx.strokeStyle = isDark ? "rgba(255, 255, 255, 0.15)" : "rgba(15, 23, 42, 0.18)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(cL, Math.round(cB) + 0.5);
      ctx.lineTo(cR, Math.round(cB) + 0.5);
      ctx.stroke();

      // ── 3. Draw segmented brick bars for each day in visible window ──
      const n = visibleData.length;
      // Time-proportional slots (Batch 3.2): a missing day or month leaves an empty slot; even slots when dates can't be read.
      const { slot, slots } = visibleSlots;
      const colWidth = cW / slots;
      const gapX = Math.max(0.6, Math.min(4, colWidth * 0.18));
      const barWidth = Math.max(1, colWidth - gapX);

      const dynamicBrickHeight = Math.max(2.5, Math.min(8, colWidth * 0.8));
      const dynamicBrickGap = Math.max(0.8, dynamicBrickHeight * 0.28);
      const slotHeight = dynamicBrickHeight + dynamicBrickGap;
      const totalPossibleBricks = Math.floor(cH / slotHeight);

      const fmtBarVal = (v: number) => {
        if (v >= 10000000) return (v / 10000000).toFixed(1) + "Cr";
        if (v >= 100000) return (v / 100000).toFixed(0) + "L";
        if (v >= 1000) return (v / 1000).toFixed(0) + "K";
        return v.toString();
      };

      const allZero = visibleData.every((d) => (d.value ?? 0) === 0);
      if (allZero) {
        ctx.save();
        ctx.font = '12px "Roboto Mono", monospace';
        ctx.fillStyle = isDark ? "#71717a" : "#a1a1aa";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("No transactions recorded for this period in your organization", cL + cW / 2, cT + cH / 2);
        ctx.restore();
      }

      for (let i = 0; i < n; i++) {
        const item = visibleData[i];
        const val = item.value ?? 0;
        const x = cL + slot[i] * colWidth + gapX / 2;

        const valRatio = Math.min(1, Math.max(0, val / yMax));
        const numBricks = Math.max(1, Math.round(valRatio * totalPossibleBricks));
        const isHovered = highlightIdx === i;

        for (let b = 0; b < numBricks; b++) {
          const brickY = cB - (b + 1) * slotHeight;
          if (brickY < cT - 2) break;

          const brickProgress = b / totalPossibleBricks;
          const rel = b / numBricks;

          if (isHovered) {
            ctx.fillStyle = themeColors.hoverGlow;
            ctx.shadowColor = themeColors.hoverGlow;
            ctx.shadowBlur = 4;
          } else if (numBricks > 6 && rel >= 0.72 && rel <= 0.86) {
            // Image 2 contrast white/dark brick mixture band
            ctx.fillStyle = isDark ? "#FFFFFF" : "#1E293B";
            ctx.shadowBlur = 0;
          } else if (brickProgress > 0.65) {
            ctx.fillStyle = themeColors.accentBrick;
            ctx.shadowBlur = 0;
          } else if (b % 4 === 0) {
            ctx.fillStyle = themeColors.secondaryBrick;
            ctx.shadowBlur = 0;
          } else {
            ctx.fillStyle = themeColors.primaryBrick;
            ctx.shadowBlur = 0;
          }

          ctx.fillRect(Math.round(x), Math.round(brickY), Math.max(1, Math.round(barWidth)), Math.round(dynamicBrickHeight));
          ctx.shadowBlur = 0;
        }

        // Numeric value directly above each bar so user can read directly
        const barTopY = cB - numBricks * slotHeight;
        const shouldDrawValue =
          isHovered ||
          n <= 35 ||
          (n <= 55 && i % 2 === 0) ||
          (n > 55 && (i % Math.ceil(n / 20) === 0 || (i > 0 && i < n - 1 && val > (visibleData[i - 1]?.value ?? 0) * 1.3 && val > (visibleData[i + 1]?.value ?? 0))));

        if (shouldDrawValue && barTopY > cT - 22) {
          ctx.save();
          ctx.font = isHovered ? 'bold 10px "Roboto Mono", monospace' : 'bold 9px "Roboto Mono", monospace';
          ctx.fillStyle = isHovered
            ? (isDark ? "#FFFFFF" : "#0F172A")
            : (isDark ? "#F2F2F2" : "#1E293B");

          if (n > 25 && !isHovered && colWidth < 22) {
            ctx.translate(x + barWidth / 2, barTopY - 4);
            ctx.rotate(-Math.PI / 4);
            ctx.textAlign = "left";
            ctx.textBaseline = "middle";
            ctx.fillText(fmtBarVal(val), 0, 0);
          } else {
            ctx.textAlign = "center";
            ctx.textBaseline = "bottom";
            ctx.fillText(fmtBarVal(val), x + barWidth / 2, barTopY - 3);
          }
          ctx.restore();
        }

        // Active Column Hover Guide
        if (isHovered) {
          ctx.strokeStyle = isDark ? "rgba(255, 255, 255, 0.15)" : "rgba(0, 0, 0, 0.15)";
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 2]);
          ctx.beginPath();
          ctx.moveTo(x + barWidth / 2, cT);
          ctx.lineTo(x + barWidth / 2, cB);
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }

      // ── 4. X-axis Date Labels ──
      if (showXAxis && n > 0) {
        ctx.font = '10px "Roboto Mono", monospace';
        ctx.fillStyle = isDark ? "#888888" : "#666666";
        ctx.textBaseline = "top";

        // Labels sit on real bars, edge-anchored to prevent clipping on zoom in / out
        const firstDate = visibleData[0]?.date;
        const lastDate = visibleData[n - 1]?.date;
        let lastLabelRight = -Infinity;

        for (let i = 0; i < n; i++) {
          const pt = visibleData[i];
          const x = cL + slot[i] * colWidth + barWidth / 2;
          const labelStr = (pt as any).bucketed ? String(pt.label) : axisLabel(pt.date, firstDate, lastDate, String(pt.date));

          const textWidth = ctx.measureText(labelStr).width;
          const half = textWidth / 2;
          let drawX = x;
          let align: CanvasTextAlign = "center";

          if (x - half < cL + 4) {
            align = "left";
            drawX = cL + 4;
          } else if (x + half > cR - 4) {
            align = "right";
            drawX = cR - 4;
          }

          const labelLeft = align === "left" ? drawX : align === "right" ? drawX - textWidth : drawX - half;
          const labelRight = labelLeft + textWidth;

          if (labelLeft < lastLabelRight + 12 && i !== n - 1) {
            continue;
          }

          ctx.textAlign = align;
          ctx.fillText(labelStr, drawX, cB + 8);
          lastLabelRight = labelRight;
        }
      }
    },
    [visibleData, visibleSlots, showYAxis, showXAxis, isDark, yMax, yTicks, themeColors, yAxisFormatter]
  );

  // Keep a stable ref to renderChart to prevent ResizeObserver thrashing
  const renderChartRef = useRef(renderChart);
  useEffect(() => {
    renderChartRef.current = renderChart;
  });

  // Stable single ResizeObserver on mount
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const ro = new ResizeObserver(() => {
      renderChartRef.current();
    });

    ro.observe(container);
    return () => ro.disconnect();
  }, []);

  // Redraw when visible data or display parameters update
  useEffect(() => {
    renderChart();
  }, [renderChart]);

  // ── Native Non-Passive Mouse-Wheel Zoom In & Zoom Out Handler ──
  // High-performance RAF-batched smooth zoom with firm, decisive step progression.
  // Reliably prevents whole-page browser zoom while providing buttery-smooth 60+ FPS zoom.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();

      const totalLen = chartData.length;
      if (totalLen <= 1) return;

      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const PAD_LEFT = 14;
      const PAD_RIGHT = showYAxis ? 56 : 14;
      const cW = Math.max(10, rect.width - PAD_LEFT - PAD_RIGHT);
      const mouseRatio = Math.max(0, Math.min(1, (mx - PAD_LEFT) / cW));

      let dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 28;
      else if (e.deltaMode === 2) dy *= 120;

      // Allow a firm, clear response per wheel tick (~12-14% window change)
      const clampedDelta = Math.max(-100, Math.min(100, dy));
      const [curStart, curEnd] = viewRangeRef.current;
      const span = curEnd - curStart;
      const minSpan = 7;
      const maxSpan = totalLen;

      // Controlled exponential zoom factor
      const sensitivity = 0.0015;
      const factor = Math.exp(clampedDelta * sensitivity);
      let newSpan = Math.round(span * factor);

      // Firm step guarantee: ensures noticeable progress on every scroll tick
      const minStep = span > 60 ? 3 : span > 20 ? 2 : 1;
      if (Math.abs(newSpan - span) < minStep) {
        if (clampedDelta > 0 && span < maxSpan) {
          newSpan = Math.min(maxSpan, span + minStep);
        } else if (clampedDelta < 0 && span > minSpan) {
          newSpan = Math.max(minSpan, span - minStep);
        }
      }

      newSpan = Math.max(minSpan, Math.min(maxSpan, newSpan));
      if (newSpan === span && ((clampedDelta > 0 && span >= maxSpan) || (clampedDelta < 0 && span <= minSpan))) {
        return;
      }

      // Anchor zoom around cursor position
      const centerIdx = curStart + mouseRatio * span;
      let newStart = Math.round(centerIdx - mouseRatio * newSpan);
      let newEnd = newStart + newSpan;

      if (newStart < 0) {
        newStart = 0;
        newEnd = Math.min(totalLen, newSpan);
      }
      if (newEnd > totalLen) {
        newEnd = totalLen;
        newStart = Math.max(0, totalLen - newSpan);
      }

      viewRangeRef.current = [newStart, newEnd];

      // Batch state update with display refresh rate via requestAnimationFrame
      if (rafIdRef.current === null) {
        rafIdRef.current = requestAnimationFrame(() => {
          rafIdRef.current = null;
          setViewRange([...viewRangeRef.current]);
        });
      }
    };

    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      canvas.removeEventListener("wheel", onWheel);
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [chartData.length, showYAxis]);

  // ── Drag-to-Pan Handlers ──
  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    isDraggingRef.current = true;
    dragStartXRef.current = e.clientX;
    dragStartRangeRef.current = [...viewRange];
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas || visibleData.length === 0) return;

    const rect = canvas.getBoundingClientRect();
    const PAD_LEFT = 14;
    const PAD_RIGHT = showYAxis ? 56 : 14;
    const cW = Math.max(10, rect.width - PAD_LEFT - PAD_RIGHT);

    // Pan across history
    if (isDraggingRef.current) {
      const deltaX = e.clientX - dragStartXRef.current;
      const [initStart, initEnd] = dragStartRangeRef.current;
      const span = initEnd - initStart;
      const shift = Math.round((deltaX / cW) * span);

      let newStart = initStart - shift;
      let newEnd = initEnd - shift;

      if (newStart < 0) {
        newStart = 0;
        newEnd = span;
      }
      if (newEnd > chartData.length) {
        newEnd = chartData.length;
        newStart = Math.max(0, chartData.length - span);
      }

      setViewRange([newStart, newEnd]);
      return;
    }

    // Hover Tooltip Detection
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;

    if (mx < PAD_LEFT || mx > rect.width - PAD_RIGHT) {
      setTooltipState((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      renderChart();
      onHover?.(null);
      return;
    }

    const colWidth = cW / visibleSlots.slots;
    const idx = nearestIndex(visibleSlots.slot, (mx - PAD_LEFT) / colWidth - 0.5);
    const point = visibleData[idx];

    setTooltipState({
      visible: true,
      x: Math.min(rect.width - 180, Math.max(10, mx + 16)),
      y: Math.max(10, my - 50),
      point,
    });

    renderChart(idx);
    onHover?.(point);
  };

  const handleMouseUp = () => {
    isDraggingRef.current = false;
  };

  const handleMouseLeave = () => {
    isDraggingRef.current = false;
    setTooltipState((prev) => ({ ...prev, visible: false }));
    renderChart();
    onHover?.(null);
  };

  const handleTouchStart = (e: React.TouchEvent<HTMLCanvasElement>) => {
    if (e.touches.length === 1) {
      isDraggingRef.current = true;
      dragStartXRef.current = e.touches[0].clientX;
      dragStartRangeRef.current = [...viewRange];
      handleTouchMove(e);
    }
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLCanvasElement>) => {
    if (e.touches.length === 0) return;
    const touch = e.touches[0];
    const canvas = canvasRef.current;
    if (!canvas || visibleData.length === 0) return;

    const rect = canvas.getBoundingClientRect();
    const PAD_LEFT = 14;
    const PAD_RIGHT = showYAxis ? 56 : 14;
    const cW = Math.max(10, rect.width - PAD_LEFT - PAD_RIGHT);

    // Pan across history if dragging
    if (isDraggingRef.current) {
      const deltaX = touch.clientX - dragStartXRef.current;
      const [initStart, initEnd] = dragStartRangeRef.current;
      const span = initEnd - initStart;
      const shift = Math.round((deltaX / cW) * span);

      let newStart = initStart - shift;
      let newEnd = initEnd - shift;

      if (newStart < 0) {
        newStart = 0;
        newEnd = span;
      }
      if (newEnd > chartData.length) {
        newEnd = chartData.length;
        newStart = Math.max(0, chartData.length - span);
      }

      setViewRange([newStart, newEnd]);
    }

    const mx = touch.clientX - rect.left;
    const my = touch.clientY - rect.top;

    if (mx < PAD_LEFT || mx > rect.width - PAD_RIGHT) {
      setTooltipState((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      renderChart();
      onHover?.(null);
      return;
    }

    const colWidth = cW / visibleSlots.slots;
    const idx = nearestIndex(visibleSlots.slot, (mx - PAD_LEFT) / colWidth - 0.5);
    const point = visibleData[idx];

    setTooltipState({
      visible: true,
      x: Math.min(rect.width - 180, Math.max(10, mx + 16)),
      y: Math.max(10, my - 50),
      point,
    });

    renderChart(idx);
    onHover?.(point);
  };

  const handleTouchEnd = () => {
    isDraggingRef.current = false;
  };

  const handleDoubleClick = () => {
    const total = chartData.length;
    setViewRange([presetStartIndex(chartData, initialDays), total]);
    setActivePreset(initialPresetLabel);
  };

  // Preset Handlers
  const handleSelectPreset = (preset: typeof PRESET_DAYS[0]) => {
    setActivePreset(preset.label);
    const total = chartData.length;
    const start = preset.label === "ALL" ? 0 : presetStartIndex(chartData, preset.days);
    setViewRange([start, total]);
  };

  const handleCustomDaysApply = (e: React.FormEvent) => {
    e.preventDefault();
    const days = parseInt(customDaysInput, 10);
    if (!isNaN(days) && days >= 2) {
      setActivePreset(`Custom (${days}D)`);
      const total = chartData.length;
      const start = presetStartIndex(chartData, days);
      setViewRange([start, total]);
    }
  };

  return (
    <div
      className={cn(
        "relative flex min-h-0 min-w-0 flex-col w-full border font-mono select-none overflow-hidden rounded-lg transition-colors duration-200",
        isDark ? "bg-[#0b0e11] border-border text-white shadow-lg" : "bg-white border-slate-200 text-slate-900 shadow-sm",
        className
      )}
      style={{ height: typeof height === "number" ? `${height}px` : height }}
    >
      {/* ── Top Header Strip ── */}
      {(title || subtitle) && (
        <div className={cn(
          "flex items-center justify-between px-4 py-2.5 border-b text-xs",
          isDark ? "border-border/60" : "border-slate-200 bg-slate-50/50"
        )}>
          <div className="flex items-center gap-2">
            <span
              className="w-2.5 h-2.5 rounded-full animate-pulse shadow-sm"
              style={{ backgroundColor: themeColors.primaryBrick }}
            />
            {title && (
              <span className={cn(
                "font-semibold uppercase tracking-wider",
                isDark ? "text-slate-100" : "text-slate-900 font-bold"
              )}>
                {title}
              </span>
            )}
            {subtitle && (
              <span className={isDark ? "text-muted-foreground" : "text-slate-500 font-medium"}>
                ({subtitle})
              </span>
            )}
          </div>
          <div className={cn(
            "text-[10px] uppercase tracking-widest hidden sm:block",
            isDark ? "text-muted-foreground" : "text-slate-500 font-medium"
          )}>
            {visibleData.length} Visible Days • Mouse Wheel to Zoom
          </div>
        </div>
      )}

      {/* ── Timeframe & Custom Days Filter Bar ── */}
      {showToolbar && (
        <div className={cn(
          "flex shrink-0 flex-wrap items-center justify-between px-3 sm:px-4 py-2 border-b text-xs gap-2",
          isDark ? "border-border/40 bg-transparent" : "border-slate-200 bg-slate-50/80"
        )}>
          {/* Preset Buttons */}
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1 sm:gap-1.5">
            <span className={cn(
              "text-[10px] uppercase mr-1",
              isDark ? "text-muted-foreground" : "text-slate-600 font-semibold"
            )}>Time:</span>
            {PRESET_DAYS.map((preset) => {
              const isActive = activePreset === preset.label;
              const available = presetAvailable(preset.days, preset.label, spanDays);
              return (
                <button
                  key={preset.label}
                  type="button"
                  disabled={!available}
                  title={available ? undefined : "The data doesn't go back this far"}
                  onClick={() => handleSelectPreset(preset)}
                  className={cn(
                    "px-2.5 py-0.5 text-xs rounded transition-all font-medium cursor-pointer border disabled:opacity-40 disabled:cursor-not-allowed",
                    isActive
                      ? themeColors.btnActive
                      : isDark
                      ? "bg-transparent text-muted-foreground border-transparent hover:text-white hover:bg-white/5"
                      : "bg-white text-slate-700 border-slate-200 hover:text-slate-900 hover:bg-slate-100 shadow-2xs"
                  )}
                >
                  {preset.label}
                </button>
              );
            })}
            {flowTimeframes && (
              <>
                <span className={cn("text-[10px] uppercase ml-2 mr-1", isDark ? "text-muted-foreground" : "text-slate-600 font-semibold")}>Group:</span>
                {TIMEFRAMES.map((tf) => (
                  <button
                    key={tf}
                    type="button"
                    aria-pressed={timeframe === tf}
                    onClick={() => handleSelectTimeframe(tf)}
                    className={cn(
                      "px-2.5 py-0.5 text-xs rounded transition-all font-medium cursor-pointer border",
                      timeframe === tf
                        ? themeColors.btnActive
                        : isDark
                        ? "bg-transparent text-muted-foreground border-transparent hover:text-white hover:bg-white/5"
                        : "bg-white text-slate-700 border-slate-200 hover:text-slate-900 hover:bg-slate-100 shadow-2xs"
                    )}
                  >
                    {tf}
                  </button>
                ))}
              </>
            )}
          </div>

          {/* User Custom Days Input Box */}
          <form onSubmit={handleCustomDaysApply} className="flex items-center gap-1.5 ml-auto">
            <div className={cn(
              "flex items-center gap-1.5 px-2 py-0.5 rounded text-xs border transition-colors",
              isDark
                ? "bg-[#14181d] border-border/60 text-white"
                : "bg-white border-slate-300 text-slate-900 focus-within:border-purple-500 shadow-2xs"
            )}>
              <Calendar className={cn("h-3 w-3", isDark ? "text-muted-foreground" : "text-slate-400")} />
              <input
                type="number"
                min="2"
                max={spanDays ?? chartData.length}
                value={customDaysInput}
                onChange={(e) => setCustomDaysInput(e.target.value)}
                placeholder="Days..."
                aria-label="Custom number of days"
                className={cn(
                  "w-16 bg-transparent text-xs font-mono focus:outline-none",
                  isDark ? "text-white placeholder:text-muted-foreground" : "text-slate-900 placeholder:text-slate-400"
                )}
              />
            </div>
            <button
              type="submit"
              className={cn(
                "px-2.5 py-0.5 text-xs border rounded transition-colors cursor-pointer font-medium shadow-xs",
                themeColors.btnApply
              )}
            >
              Apply
            </button>
          </form>
        </div>
      )}

      {/* ── Canvas Wrap with Mouse Wheel Zoom & Pan ── */}
      <div
        ref={containerRef}
        className="relative flex-1 min-h-0 min-w-0 w-full touch-none"
        style={{ touchAction: "none", overscrollBehavior: "contain" }}
      >
        <canvas
          ref={canvasRef}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={handleMouseLeave}
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
          onTouchCancel={handleTouchEnd}
          onDoubleClick={handleDoubleClick}
          className="absolute inset-0 block w-full h-full cursor-crosshair touch-none"
          style={{ touchAction: "none", overscrollBehavior: "contain" }}
          title="Mouse wheel to zoom in/out • Click and drag to pan • Double-click to reset"
        />

        {(loading || error) && (
          <div
            role={error ? "alert" : "status"}
            aria-busy={loading && !error ? true : undefined}
            className={cn(
              "absolute inset-0 z-40 flex items-center justify-center px-4 text-center text-xs font-mono",
              isDark ? "bg-[#0A0A0A] text-muted-foreground" : "bg-white text-slate-500",
              error && (isDark ? "text-rose-400" : "text-rose-600")
            )}
          >
            {error || "Loading chart data..."}
          </div>
        )}

        {!loading && !error && chartData.length === 0 && (
          <div
            role="status"
            className={cn(
              "absolute inset-0 z-20 flex items-center justify-center px-4 text-center text-xs font-mono",
              isDark ? "text-muted-foreground" : "text-slate-500"
            )}
          >
            {emptyMessage}
          </div>
        )}

        {/* Floating Tooltip */}
        {tooltipState.visible && tooltipState.point && (
          <div
            className="absolute pointer-events-none z-30 transition-transform duration-75 ease-out shadow-2xl backdrop-blur-md px-3.5 py-2.5 border rounded-none text-xs font-mono"
            style={{
              left: `${tooltipState.x}px`,
              top: `${tooltipState.y}px`,
              backgroundColor: isDark ? "#161616" : "#ffffff",
              borderColor: isDark ? "#272727" : "#cbd5e1",
              color: isDark ? "#F2F2F2" : "#0f172a",
              boxShadow: isDark ? "0 10px 25px -5px rgba(0, 0, 0, 0.8)" : "0 10px 25px -5px rgba(0, 0, 0, 0.15)",
            }}
          >
            <div className={cn(
              "text-[11px] font-semibold pb-1.5 mb-1.5 border-b flex items-center justify-between gap-4",
              isDark ? "text-muted-foreground border-border/40" : "text-slate-600 border-slate-200"
            )}>
              <span>{tooltipState.point.label || String(tooltipState.point.date)}</span>
              <span className="text-[9px] uppercase px-1 py-0.5 rounded bg-muted/30 font-medium">Daily Telemetry</span>
            </div>
            <div className="flex items-center justify-between gap-6">
              <span className={isDark ? "text-[#757575]" : "text-slate-500"}>{metricLabel}:</span>
              <span className="font-bold tabular-nums text-sm" style={{ color: themeColors.primaryBrick }}>
                {tooltipValueFormatter(tooltipState.point.value ?? 0)}
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default DailyBrickBarChart;
