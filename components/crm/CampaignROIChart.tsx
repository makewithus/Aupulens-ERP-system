"use client";

import React, { useEffect, useState, useMemo } from "react";
import { Loader2 } from "lucide-react";
import { useThemeStore } from "@/store/themeStore";
import { TradingLineChart, LineDataPoint } from "@/components/charts/TradingLineChart";
import { cn } from "@/lib/utils";
// Type only (erased at build): ties this chart to the response contract of GET /api/crm/reports/roi-trend.
import type { RoiTrendPoint } from "@/lib/crm/campaignROITrend";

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
  const theme = useThemeStore((state) => state.theme);
  const isDark = theme !== "light";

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

  const chartData: LineDataPoint[] = useMemo(() => {
    return allPoints.map((p) => ({
      date: p.date,
      value: p.roiPercentage,
      label: new Date(p.date + "T00:00:00").toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
      }),
    }));
  }, [allPoints]);

  const latestPoint = allPoints[allPoints.length - 1];
  const latestRoi = latestPoint ? latestPoint.roiPercentage : null;

  return (
    <div
      className={cn(
        "rounded-lg border font-mono w-full relative transition-colors duration-200",
        isDark ? "bg-[#0A0A0A] border-[#272727] text-[#F2F2F2]" : "bg-white border-[#e5e5e5] text-foreground"
      )}
    >
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4 p-4 border-b border-[#272727]/60">
        <div>
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-[#8AE06C] animate-pulse"></span>
            <h2 className="text-base font-semibold uppercase tracking-wider">
              Campaign ROI Trend
            </h2>
            <span className="text-[10px] uppercase font-mono px-1.5 py-0.5 rounded bg-[#8AE06C]/15 text-[#8AE06C] border border-[#8AE06C]/30">
              Daily Cumulative
            </span>
          </div>
          <p className="text-[11px] text-[#757575] mt-0.5">
            Cumulative Return on Investment percentage · Continuous historical telemetry
          </p>
        </div>

        <div className="flex items-center gap-4 text-xs">
          <div className="text-right">
            <span className="text-[10px] text-[#757575] uppercase tracking-wider block">
              Current ROI
            </span>
            <span className={cn("text-base font-bold", latestRoi === null ? "text-[#757575]" : latestRoi >= 0 ? (isDark ? "text-[#8AE06C]" : "text-[#16A34A]") : "text-[#F56868]")}>
              {latestRoi === null ? "—" : `${latestRoi.toFixed(1)}%`}
            </span>
          </div>
        </div>
      </div>

      <div className="p-3">
        {loading ? (
          <div className="flex items-center justify-center min-h-[420px] gap-2 text-[#757575] text-sm">
            <Loader2 className="h-4 w-4 animate-spin text-[#8AE06C]" />
            Loading ROI trend…
          </div>
        ) : failed ? (
          <div role="alert" className="flex items-center justify-center min-h-[420px] text-sm text-[#F56868]">
            Couldn&apos;t load the ROI trend. Please try again later.
          </div>
        ) : (
          <TradingLineChart
            data={chartData}
            emptyMessage="No campaign budget recorded yet, so there is no ROI to show"
            valueKey="value"
            dateKey="date"
            metricLabel="ROI Percentage"
            title="CAMPAIGN ROI"
            currencyPrefix=""
            colorTheme="white"
            height={440}
            showTopStats={true}
            showToolbar={true}
            showMA={true}
            isDark={isDark}
          />
        )}
      </div>
    </div>
  );
}
