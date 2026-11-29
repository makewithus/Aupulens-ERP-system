"use client";

import React, { useEffect, useState, useMemo } from "react";
import dynamic from "next/dynamic";
import { useThemeStore } from "@/store/themeStore";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

const AnalyticsExplorerChart = dynamic(
  () => import("@/components/charts/AnalyticsExplorerChart").then((m) => m.AnalyticsExplorerChart),
  { ssr: false, loading: () => <Skeleton className="h-[640px] w-full rounded-none" /> },
);

interface RevenueTrendPoint {
  monthKey: string;
  label: string;
  monthValue: number;
  cumulativeValue: number;
}

interface DailyRevenuePoint {
  date: string;
  dayValue: number;
  cumulativeValue: number;
}

export function RevenueTrendChart() {
  const theme = useThemeStore((state) => state.theme);
  const isDark = theme !== "light";

  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [points, setPoints] = useState<RevenueTrendPoint[]>([]);
  const [dailyPoints, setDailyPoints] = useState<DailyRevenuePoint[]>([]);
  const [totalRevenue, setTotalRevenue] = useState(0);

  useEffect(() => {
    fetch("/api/crm/reports/revenue-trend?months=12")
      .then((res) => res.json())
      .then((d) => {
        if (d.success && d.data) {
          if (Array.isArray(d.data.points)) setPoints(d.data.points);
          if (Array.isArray(d.data.dailyPoints)) setDailyPoints(d.data.dailyPoints);
          if (typeof d.data.totalRevenue === "number") setTotalRevenue(d.data.totalRevenue);
        } else {
          setFailed(true);
        }
        setLoading(false);
      })
      .catch(() => {
        setFailed(true);
        setLoading(false);
      });
  }, []);

  const explorerData = useMemo(() => {
    if (dailyPoints.length > 0) {
      return dailyPoints.map((p) => ({
        date: p.date,
        value: p.cumulativeValue,
        inflow: p.dayValue,
      }));
    }
    if (points.length > 0) {
      return points.map((p) => ({
        date: p.monthKey.length === 7 ? `${p.monthKey}-01` : p.monthKey,
        value: p.cumulativeValue,
        inflow: p.monthValue,
      }));
    }
    return [];
  }, [dailyPoints, points]);

  function fmtHeader(v: number) {
    if (v >= 10000000) return "₹" + (v / 10000000).toFixed(2) + " Cr";
    if (v >= 100000) return "₹" + (v / 100000).toFixed(2) + " L";
    return "₹" + v.toLocaleString("en-IN");
  }

  return (
    <div className="space-y-3 font-mono">
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4 pb-3 border-b border-border">
        <div>
          <div className="flex items-center gap-2">
            <span className="h-1.5 w-1.5 rounded-none bg-(--positive)" />
            <h2 className="font-sans text-2xl tracking-[-0.05em] text-foreground">
              Cumulative Revenue Trend
            </h2>
            <span className="text-[10px] uppercase font-mono px-1.5 py-0.5 rounded-none bg-(--positive)/10 text-(--positive) border border-(--positive)/30">
              Closed Won
            </span>
          </div>
          <p className="mt-1 font-mono text-[13px] text-muted-foreground">
            Interactive historical explorer. Scroll to zoom, drag to pan, use the navigator strip to jump through history.
          </p>
        </div>
        <div className="text-right">
          <span className="text-[10px] text-muted-foreground uppercase tracking-wider block">
            Revenue (12 mo)
          </span>
          <span className="text-lg font-medium text-(--positive) font-sans tabular-nums">
            {fmtHeader(totalRevenue)}
          </span>
        </div>
      </div>

      <AnalyticsExplorerChart
        defaultType="area"
        data={explorerData}
        metricLabel="Cumulative Revenue"
        metricAggregation="latest"
        currencyPrefix="₹"
        loading={loading}
        error={failed ? "Couldn't load the revenue trend. Please try again later." : null}
      />
    </div>
  );
}
