"use client";

import React, { useEffect, useState, useMemo } from "react";
import dynamic from "next/dynamic";
import { Loader2 } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
// Type only (erased at build): ties this chart to the response contract of GET /api/crm/reports/roi-trend.
import type { RoiTrendPoint } from "@/lib/crm/campaignROITrend";

const AnalyticsExplorerChart = dynamic(
  () => import("@/components/charts/AnalyticsExplorerChart").then((m) => m.AnalyticsExplorerChart),
  { ssr: false, loading: () => <Skeleton className="h-[640px] w-full rounded-none" /> },
);

/** Source of the ROI trend (owner decision D-02). `/api/crm/reports/roi` is the per-campaign snapshot and stays as it is. */
export const ROI_TREND_ENDPOINT = "/api/crm/reports/roi-trend";

/**
 * Days before any campaign budget exists have no ROI (the API reports 0 there), so the series starts at the first day
 * with a budget. Real points keep their own dates and values; nothing is generated.
 */
export function roiPointsWithBudget(points: RoiTrendPoint[]): RoiTrendPoint[] {
  const first = points.findIndex((p) => p.cumulativeBudget > 0);
  return first < 0 ? [] : points.slice(first);
}

export function CampaignROIChart() {
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [allPoints, setAllPoints] = useState<RoiTrendPoint[]>([]);

  useEffect(() => {
    fetch(ROI_TREND_ENDPOINT)
      .then((res) => res.json())
      .then((d) => {
        if (d.success && Array.isArray(d.data?.points)) setAllPoints(roiPointsWithBudget(d.data.points));
        else setFailed(true);
      })
      .catch(() => setFailed(true))
      .finally(() => setLoading(false));
  }, []);

  const explorerData = useMemo(() => {
    return allPoints.map((p) => ({
      date: p.date,
      value: p.roiPercentage,
      inflow: p.roiPercentage,
    }));
  }, [allPoints]);

  const latestPoint = allPoints[allPoints.length - 1];
  const latestRoi = latestPoint ? latestPoint.roiPercentage : null;

  return (
    <div className="border border-border bg-card rounded-none font-mono w-full relative transition-colors duration-200">
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4 p-4 border-b border-border">
        <div>
          <div className="flex items-center gap-2">
            <span className="h-1.5 w-1.5 rounded-none bg-(--positive)" />
            <h2 className="text-xs uppercase tracking-wider font-mono text-muted-foreground">
              Campaign ROI Trend
            </h2>
            <span className="text-[10px] uppercase font-mono px-1.5 py-0.5 rounded-none bg-(--positive)/10 text-(--positive) border border-(--positive)/30">
              Daily Cumulative
            </span>
          </div>
          <p className="text-[11px] text-muted-foreground mt-0.5">
            Cumulative Return on Investment percentage · Continuous historical telemetry
          </p>
        </div>

        <div className="flex items-center gap-4 text-xs">
          <div className="text-right">
            <span className="text-[10px] text-muted-foreground uppercase tracking-wider block">
              Current ROI
            </span>
            <span className={cn("text-lg font-medium font-sans tabular-nums", latestRoi === null ? "text-muted-foreground" : latestRoi >= 0 ? "text-(--positive)" : "text-(--negative-text)")}>
              {latestRoi === null ? "—" : `${latestRoi.toFixed(1)}%`}
            </span>
          </div>
        </div>
      </div>

      <div className="p-3">
        {loading ? (
          <div className="flex items-center justify-center min-h-[420px] gap-2 text-muted-foreground text-sm">
            <Loader2 className="h-4 w-4 animate-spin text-(--positive)" />
            Loading ROI trend…
          </div>
        ) : failed ? (
          <div role="alert" className="flex items-center justify-center min-h-[420px] text-sm text-(--negative-text)">
            Couldn&apos;t load the ROI trend. Please try again later.
          </div>
        ) : explorerData.length === 0 ? (
          <div className="flex items-center justify-center min-h-[420px] text-sm text-muted-foreground">
            No campaign budget recorded yet, so there is no ROI to show
          </div>
        ) : (
          <AnalyticsExplorerChart
            defaultType="area"
            data={explorerData}
            metricLabel="ROI Percentage"
            metricAggregation="latest"
            currencyPrefix=""
            valueSuffix="%"
            loading={loading}
            error={failed ? "Couldn't load the ROI trend. Please try again later." : null}
          />
        )}
      </div>
    </div>
  );
}
