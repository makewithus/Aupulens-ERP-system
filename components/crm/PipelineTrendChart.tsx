"use client";

import React, { useEffect, useState, useMemo } from "react";
import dynamic from "next/dynamic";
import { motion } from "framer-motion";
import { Loader2 } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

const AnalyticsExplorerChart = dynamic(
  () => import("@/components/charts/AnalyticsExplorerChart").then((m) => m.AnalyticsExplorerChart),
  { ssr: false, loading: () => <Skeleton className="h-[640px] w-full rounded-none" /> },
);

interface MonthlyPipelinePoint {
  monthKey: string;
  label: string;
  totalValue: number;
  weightedValue: number;
  byStage: Record<string, number>;
}

interface DailyPipelinePoint {
  date: string;
  value: number;
  weightedValue: number;
  count: number;
  byStage: Record<string, number>;
}

const STAGE_COLORS: Record<string, string> = {
  "Prospecting": "#6CADF5", // Brand Blue
  "Discovery": "#88C2FF", // Sky
  "Requirement Gathering": "#F1DF38", // Brand Yellow
  "Solution Fit": "#F6E668", // Gold
  "Proposal Sent": "#A77DFF", // Brand Purple
  "Negotiation": "#B595FF", // Lavender
  "Approval": "#F1DF38", // Warm Yellow
  "Closed Won": "#8AE06C", // Brand Green
  "Closed Lost": "#757575", // Secondary Grey
};
const FALLBACK_COLORS = ["#A77DFF", "#6CADF5", "#8AE06C", "#F1DF38", "#F56868", "#B595FF", "#88C2FF", "#757575"];
const stageColor = (stage: string, idx: number) => STAGE_COLORS[stage] || FALLBACK_COLORS[idx % FALLBACK_COLORS.length];

const STANDARD_CRM_STAGES = [
  "Prospecting",
  "Discovery",
  "Requirement Gathering",
  "Solution Fit",
  "Proposal Sent",
  "Negotiation",
  "Approval",
  "Closed Won",
];

export function PipelineTrendChart() {
  const [isAdvanced, setIsAdvanced] = useState(false); // false = Overview, true = By Stage
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [dailyData, setDailyData] = useState<DailyPipelinePoint[]>([]);
  const [months, setMonths] = useState<MonthlyPipelinePoint[]>([]);
  const [stages, setStages] = useState<string[]>(STANDARD_CRM_STAGES);

  useEffect(() => {
    fetch("/api/crm/reports/pipeline-trend?months=12")
      .then((res) => res.json())
      .then((d) => {
        if (d.success && d.data) {
          if (d.data.dailyPoints && d.data.dailyPoints.length > 0) {
            setDailyData(d.data.dailyPoints);
          }
          if (d.data.months && d.data.months.length > 0) {
            setMonths(d.data.months);
          }
          if (d.data.stages && d.data.stages.length > 0) {
            setStages(d.data.stages);
          }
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

  const fullDailyDataset: DailyPipelinePoint[] = dailyData;

  // Overview points for AnalyticsExplorerChart
  const overviewData = useMemo(() => {
    return fullDailyDataset.map((d) => ({
      date: d.date,
      value: d.value,
      total: d.value,
      inflow: d.value,
    }));
  }, [fullDailyDataset]);

  // Multi-stage data for AnalyticsExplorerChart in "By Stage Breakdown"
  const stageChartData = useMemo(() => {
    return fullDailyDataset.map((d) => {
      const row: { date: string; total: number; value: number; [key: string]: any } = {
        date: d.date,
        total: d.value,
        value: d.value,
        inflow: d.value,
      };
      for (const st of stages) {
        row[st] = d.byStage?.[st] || 0;
      }
      return row;
    });
  }, [fullDailyDataset, stages]);

  const stageSeries = useMemo(() => {
    const populated = stages.filter((st) => fullDailyDataset.some((d) => (d.byStage?.[st] || 0) > 0));
    const active = populated.length > 0 ? populated : stages;
    return active.map((st, i) => ({
      key: st,
      name: st,
      color: stageColor(st, stages.indexOf(st) >= 0 ? stages.indexOf(st) : i),
    }));
  }, [stages, fullDailyDataset]);

  return (
    <div className="border border-border bg-card rounded-none font-mono w-full relative transition-colors duration-200">
      {/* ── Top Header Strip ── */}
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4 p-4 border-b border-border">
        <div>
          <div className="flex items-center gap-2">
            <span className="h-1.5 w-1.5 rounded-none bg-(--positive)" />
            <h2 className="text-xs uppercase tracking-wider font-mono text-muted-foreground">
              Sales Pipeline Trend
            </h2>
            <span className="text-[10px] uppercase font-mono px-1.5 py-0.5 rounded-none bg-(--ai)/10 text-(--ai) border border-(--ai)/30">
              Live Daily
            </span>
          </div>
          <p className="text-[11px] text-muted-foreground mt-0.5">
            Continuous daily pipeline value created · Real-time opportunity velocity
          </p>
        </div>

        {/* ── Mode Toggle: Overview vs By Stage ── */}
        <div className="flex items-center gap-1 p-0.5 rounded-none border border-border bg-muted text-xs">
          <button
            type="button"
            onClick={() => setIsAdvanced(false)}
            className={cn(
              "relative px-3 py-1 rounded-none transition-all font-mono text-xs cursor-pointer",
              !isAdvanced
                ? "text-foreground font-medium"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            {!isAdvanced && (
              <motion.span
                layoutId="pipeline-mode-indicator"
                className="absolute inset-0 bg-card shadow-xs"
                transition={{ type: "spring", stiffness: 450, damping: 36, mass: 0.7 }}
              />
            )}
            <span className="relative z-10">Overview Line</span>
          </button>
          <button
            type="button"
            onClick={() => setIsAdvanced(true)}
            className={cn(
              "relative px-3 py-1 rounded-none transition-all font-mono text-xs cursor-pointer",
              isAdvanced
                ? "text-foreground font-medium"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            {isAdvanced && (
              <motion.span
                layoutId="pipeline-mode-indicator"
                className="absolute inset-0 bg-card shadow-xs"
                transition={{ type: "spring", stiffness: 450, damping: 36, mass: 0.7 }}
              />
            )}
            <span className="relative z-10">By Stage Breakdown</span>
          </button>
        </div>
      </div>

      {/* ── Content View: Standard Canonical Financial Explorer Chart ── */}
      {loading ? (
        <div className="flex items-center justify-center min-h-[460px] gap-2 text-muted-foreground text-sm">
          <Loader2 className="h-4 w-4 animate-spin text-white" />
          Loading pipeline telemetry…
        </div>
      ) : fullDailyDataset.length === 0 ? (
        <div role="status" className="flex items-center justify-center min-h-[460px] text-sm text-muted-foreground">
          {failed ? "Couldn't load the pipeline trend. Please try again later." : "No pipeline history recorded yet."}
        </div>
      ) : !isAdvanced ? (
        /* ── Overview Mode: Canonical AnalyticsExplorerChart ── */
        <AnalyticsExplorerChart
          defaultType="area"
          data={overviewData}
          series={[{ key: "value", name: "Pipeline Velocity", color: "#6CADF5" }]}
          metricLabel="Pipeline Value"
          currencyPrefix="₹"
          loading={loading}
          error={failed ? "Couldn't load the pipeline trend. Please try again later." : null}
          className="border-t-0 border-x-0 border-b-0"
        />
      ) : (
        /* ── By Stage Mode: Canonical AnalyticsExplorerChart with Stage Series Breakdown ── */
        <AnalyticsExplorerChart
          defaultType="area"
          data={stageChartData}
          series={stageSeries}
          metricLabel="Pipeline Value"
          currencyPrefix="₹"
          loading={loading}
          error={failed ? "Couldn't load the pipeline trend. Please try again later." : null}
          className="border-t-0 border-x-0 border-b-0"
        />
      )}
    </div>
  );
}
