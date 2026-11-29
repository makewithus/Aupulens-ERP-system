"use client";

import { useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { ChartCard } from "./ChartCard";
import { useThemeStore } from "@/store/themeStore";
import { axisLabel } from "@/lib/charts/timeRange";
import { Skeleton } from "@/components/ui/skeleton";
import { TrendingUp, ShoppingBag } from "lucide-react";
import { cn } from "@/lib/utils";

const CanonicalCategoricalChart = dynamic(
  () =>
    import("@/components/charts/CanonicalCategoricalChart").then(
      (m) => m.CanonicalCategoricalChart
    ),
  {
    ssr: false,
    loading: () => <Skeleton className="h-[520px] w-full rounded-none" />,
  }
);

interface DashboardChartsProps {
  summary: any;
  formatCurrency: (value: number) => string;
  enabledModules: readonly string[];
}

export function DashboardCharts({
  summary,
  formatCurrency,
  enabledModules,
}: DashboardChartsProps) {
  const theme = useThemeStore((state) => state.theme);
  const isDark = theme !== "light";

  const [activeMetric, setActiveMetric] = useState<"revenue" | "orders">("revenue");

  const revenue = summary.finance.totalRevenue;
  const expenses = summary.finance.totalExpenses;
  const net = summary.finance.netIncome;

  const profitAvailable = summary.finance.profitAvailable === true;
  const margin = profitAvailable && revenue > 0 ? (net / revenue) * 100 : null;

  // Year in the month label only when the six months cross a year ("Dec 2026", "Jan 2027"); `period` is YYYY-MM (IST).
  const chartData = useMemo(() => {
    const raw: any[] = summary.chartData || [];
    return raw.map((d) => {
      const label = axisLabel(d.period, raw[0]?.period, raw.at(-1)?.period, d.month);
      return {
        ...d,
        date: d.period || d.month,
        period: d.period || d.month,
        label,
        month: d.month || label,
        revenue: Number(d.revenue) || 0,
        amount: Number(d.revenue) || 0,
        orders: Number(d.orders) || 0,
        count: Number(d.orders) || 0,
      };
    });
  }, [summary.chartData]);

  const hasFinance = enabledModules.includes("finance");
  const hasSales = enabledModules.includes("sales");

  if (!hasFinance && !hasSales) return null;

  const isRevenue = activeMetric === "revenue";

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-3 items-stretch">
      {/* ── 1. Financial Health Card (1/3 column) ── */}
      {hasFinance && (
        <ChartCard
          title="Financial Health"
          subtitle="All time · Posted revenue, costs & net income"
          className="lg:col-span-1"
        >
          <div className="flex h-full flex-col divide-y divide-border/50 font-mono">
            <div className="flex-1 flex flex-col justify-center py-4 first:pt-1">
              <p className="text-[10px] uppercase tracking-[0.22em] text-muted-foreground">
                Revenue
              </p>
              <p className="mt-1.5 font-sans tabular-nums text-3xl font-medium tracking-[-0.04em] text-foreground">
                {formatCurrency(revenue)}
              </p>
            </div>

            <div className="flex-1 flex flex-col justify-center py-4">
              <p className="text-[10px] uppercase tracking-[0.22em] text-muted-foreground">
                Expenses
              </p>
              <p className="mt-1.5 font-sans tabular-nums text-2xl sm:text-[28px] font-medium tracking-[-0.04em] text-foreground">
                {formatCurrency(expenses)}
              </p>
            </div>

            <div className="flex-1 flex flex-col justify-center gap-3.5 py-4 last:pb-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] uppercase tracking-[0.18em] text-muted-foreground">
                  Net Income
                </span>
                <span
                  className={cn(
                    "font-sans tabular-nums text-xl sm:text-2xl font-medium tracking-[-0.03em]",
                    !profitAvailable
                      ? "text-muted-foreground"
                      : net >= 0
                      ? "text-(--positive)"
                      : "text-(--negative-text)"
                  )}
                >
                  {profitAvailable ? formatCurrency(net) : "Unavailable"}
                </span>
              </div>

              <div className="h-1.5 overflow-hidden rounded-none bg-muted">
                <div
                  className="h-full bg-(--positive) transition-all duration-500"
                  style={{ width: `${Math.max(0, Math.min(100, margin ?? 0))}%` }}
                />
              </div>

              <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                <span>Profit Margin</span>
                <span className="font-medium text-foreground">
                  {margin === null ? "Unavailable" : `${margin.toFixed(1)}%`}
                </span>
              </div>
            </div>
          </div>
        </ChartCard>
      )}

      {/* ── 2. Unified Expansive Canonical Explorer (2/3 column) ── */}
      <div className={cn(hasFinance ? "lg:col-span-2" : "lg:col-span-3")}>
        <CanonicalCategoricalChart
          key={activeMetric}
          title={isRevenue ? "Revenue Trend" : "Order Activity"}
          subtitle={isRevenue ? "Last 6 months performance" : "Monthly operational counts"}
          data={chartData}
          xAxisKey="label"
          series={
            isRevenue
              ? [{ key: "revenue", name: "Posted Revenue", color: "#8AE06C" }]
              : [{ key: "orders", name: "Operational Orders", color: "#A77DFF" }]
          }
          defaultType={isRevenue ? "area" : "bar"}
          currencyPrefix={isRevenue ? "₹" : ""}
          metricLabel={isRevenue ? "Period Revenue" : "Period Orders"}
          height={260}
          headerAction={
            hasFinance && hasSales ? (
              <div className="flex items-center border border-border p-0.5 bg-muted/20">
                <button
                  type="button"
                  onClick={() => setActiveMetric("revenue")}
                  className={cn(
                    "flex items-center gap-1.5 px-2 sm:px-3 py-1 text-[11px] sm:text-xs font-mono transition-all cursor-pointer whitespace-nowrap",
                    activeMetric === "revenue"
                      ? "bg-foreground text-background font-semibold shadow-xs"
                      : "text-muted-foreground hover:text-foreground hover:bg-muted/40"
                  )}
                >
                  <TrendingUp className="h-3 w-3 shrink-0" />
                  <span>Revenue <span className="hidden sm:inline">Trend </span>(₹)</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveMetric("orders")}
                  className={cn(
                    "flex items-center gap-1.5 px-2 sm:px-3 py-1 text-[11px] sm:text-xs font-mono transition-all cursor-pointer whitespace-nowrap",
                    activeMetric === "orders"
                      ? "bg-foreground text-background font-semibold shadow-xs"
                      : "text-muted-foreground hover:text-foreground hover:bg-muted/40"
                  )}
                >
                  <ShoppingBag className="h-3 w-3 shrink-0" />
                  <span>Order<span className="hidden sm:inline"> Activity</span></span>
                </button>
              </div>
            ) : undefined
          }
        />
      </div>
    </div>
  );
}
