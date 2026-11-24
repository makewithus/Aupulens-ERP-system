"use client";

import { useState, useMemo } from "react";
import { ResponsiveContainer, PieChart, Pie, Cell, Tooltip } from "recharts";
import { useReducedMotion } from "framer-motion";
import { cn } from "@/lib/utils";

const inr = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  maximumFractionDigits: 0,
});

const DEFAULT_THEME_COLORS = [
  "var(--chart-4)",
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-5)",
  "var(--chart-3)",
];

export interface DonutDataItem {
  name: string;
  value: number;
  color?: string;
}

export interface CanonicalDonutChartProps {
  data: DonutDataItem[];
  totalLabel?: string;
  currencyPrefix?: string;
  maxSlices?: number;
  className?: string;
  emptyMessage?: string;
  layout?: "grid" | "stacked" | "auto";
  formatValue?: (v: number) => string;
}

export function CanonicalDonutChart({
  data = [],
  totalLabel = "Total",
  currencyPrefix = "₹",
  maxSlices = 5,
  className,
  emptyMessage = "No allocation data available",
  layout = "auto",
  formatValue,
}: CanonicalDonutChartProps) {
  const [active, setActive] = useState<number | null>(null);
  const reduce = useReducedMotion();

  const formatVal = (v: number) => {
    if (formatValue) return formatValue(v);
    if (currencyPrefix === "₹") return inr.format(v);
    if (currencyPrefix) return `${currencyPrefix}${Math.round(v).toLocaleString("en-IN")}`;
    return Math.round(v).toLocaleString("en-IN");
  };

  // Process data: take top `maxSlices`, sum remaining into "Others"
  const { processedData, total } = useMemo(() => {
    const valid = (data || [])
      .filter((d) => typeof d.value === "number" && d.value > 0)
      .sort((a, b) => b.value - a.value);

    const sum = valid.reduce((acc, d) => acc + d.value, 0);
    if (sum === 0) return { processedData: [], total: 0 };

    if (valid.length <= maxSlices) {
      const items = valid.map((d, i) => ({
        ...d,
        color: d.color || DEFAULT_THEME_COLORS[i % DEFAULT_THEME_COLORS.length],
      }));
      return { processedData: items, total: sum };
    }

    const top = valid.slice(0, maxSlices - 1);
    const remainder = valid.slice(maxSlices - 1);
    const othersVal = remainder.reduce((acc, d) => acc + d.value, 0);

    const items = top.map((d, i) => ({
      ...d,
      color: d.color || DEFAULT_THEME_COLORS[i % DEFAULT_THEME_COLORS.length],
    }));

    if (othersVal > 0) {
      items.push({
        name: "Others",
        value: othersVal,
        color: DEFAULT_THEME_COLORS[maxSlices - 1] || "var(--muted-foreground)",
      });
    }

    return { processedData: items, total: sum };
  }, [data, maxSlices]);

  if (processedData.length === 0 || total === 0) {
    return (
      <div className={cn("flex h-[260px] w-full items-center justify-center font-mono text-xs text-muted-foreground", className)}>
        {emptyMessage}
      </div>
    );
  }

  const dim = (i: number) => (active === null || active === i ? 1 : 0.3);

  const isStacked = layout === "stacked";
  const isGrid = layout === "grid";

  return (
    <div
      className={cn(
        "grid items-center gap-6",
        isStacked ? "grid-cols-1" : isGrid ? "grid-cols-1 xl:grid-cols-[240px_1fr]" : "grid-cols-1 xl:grid-cols-[240px_1fr]",
        className
      )}
    >
      {/* Chart Visual */}
      <div
        role="img"
        aria-label={`${totalLabel}, total ${inr.format(total)}`}
        className="relative mx-auto h-[240px] w-full max-w-[240px] shrink-0"
      >
        <ResponsiveContainer width="100%" height="100%">
          <PieChart>
            <Pie
              data={processedData}
              dataKey="value"
              nameKey="name"
              innerRadius="62%"
              outerRadius="92%"
              paddingAngle={1}
              stroke="var(--card)"
              strokeWidth={2}
              startAngle={90}
              endAngle={-270}
              isAnimationActive={!reduce}
              onMouseEnter={(_, i) => setActive(i)}
              onMouseLeave={() => setActive(null)}
            >
              {processedData.map((e, i) => (
                <Cell key={e.name} fill={e.color} fillOpacity={dim(i)} className="transition-opacity duration-150 cursor-pointer" />
              ))}
            </Pie>
            <Tooltip
              content={({ active: on, payload }) =>
                on && payload?.[0] ? (
                  <div className="border border-border bg-card px-3 py-2 font-mono text-[13px] text-card-foreground shadow-lg">
                    <span className="text-muted-foreground">{payload[0].name}:</span>{" "}
                    <span className="font-medium text-foreground">{formatVal(Number(payload[0].value))}</span>
                  </div>
                ) : null
              }
            />
          </PieChart>
        </ResponsiveContainer>

        {/* Center Label */}
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
          <p className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">{totalLabel}</p>
          <p className="font-mono text-base font-semibold tabular-nums text-foreground">{formatVal(total)}</p>
        </div>
      </div>

      {/* Interactive Legend with Values and Percentages */}
      <ul className="w-full font-mono text-[12px] space-y-0.5" onMouseLeave={() => setActive(null)}>
        {processedData.map((e, i) => (
          <li
            key={e.name}
            onMouseEnter={() => setActive(i)}
            style={{ opacity: dim(i) }}
            className="grid grid-cols-[1fr_auto_auto] items-center gap-x-4 border-b border-border/40 py-2 transition-opacity cursor-pointer last:border-b-0 hover:bg-muted/30 px-1.5"
          >
            <span className="flex items-center gap-2 truncate">
              <span className="h-2.5 w-2.5 shrink-0" style={{ background: e.color }} />
              <span className="truncate">{e.name}</span>
            </span>
            <span className="text-right tabular-nums text-muted-foreground">
              {((e.value / total) * 100).toFixed(1)}%
            </span>
            <span className="text-right tabular-nums font-medium text-foreground">
              {formatVal(e.value)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

