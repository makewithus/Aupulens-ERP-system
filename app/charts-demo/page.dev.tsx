"use client";

import { useState } from "react";
import { DailyBrickBarChart } from "@/components/charts/DailyBrickBarChart";
import { TradingLineChart } from "@/components/charts/TradingLineChart";
import { RevenueTrendChart } from "@/components/crm/RevenueTrendChart";
import { CampaignROIChart } from "@/components/crm/CampaignROIChart";
import { UpcomingRenewalsChart } from "@/components/crm/UpcomingRenewalsChart";
import { SupportPerformanceChart } from "@/components/crm/SupportPerformanceChart";
import { ChurnRiskChart } from "@/components/crm/ChurnRiskChart";
import { DraggableVisualization } from "@/components/finance/DraggableVisualization";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { BarChart3, LineChart as LineChartIcon, Layers, Sparkles, Moon, Sun, Activity } from "lucide-react";
import { useThemeStore } from "@/store/themeStore";
import { cn } from "@/lib/utils";

export default function ChartsDemoPage() {
  const { theme, toggleTheme } = useThemeStore();
  const isDark = theme !== "light";
  const [showDraggable, setShowDraggable] = useState(false);
  const [draggableChartType, setDraggableChartType] = useState<"bar" | "line">("bar");

  return (
    <div
      className={cn(
        "min-h-screen font-mono p-4 md:p-8 transition-colors duration-200",
        isDark ? "bg-[#0A0A0A] text-[#F2F2F2]" : "bg-[#f8fafc] text-[#0f172a]"
      )}
    >
      {/* Persistent demo-data notice (D-08): this page shows generated sample values, never business records. */}
      <div
        role="note"
        className="sticky top-0 z-50 -mx-4 md:-mx-8 -mt-4 md:-mt-8 mb-6 px-4 py-2 text-center text-xs font-semibold uppercase tracking-wider bg-amber-400 text-black border-b border-amber-600"
      >
        Demo Data — sample values for chart demonstration only, not your business records
      </div>

      {/* Top Banner Header */}
      <header className="max-w-7xl mx-auto mb-8 border-b border-[#272727]/60 pb-6 flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
        <div>
          <div className="flex items-center gap-2 mb-2">
            <span className="px-2.5 py-0.5 text-[10px] tracking-wider uppercase font-semibold bg-[#A77DFF]/15 text-[#A77DFF] border border-[#A77DFF]/30">
              Aupulens Brand Color System
            </span>
            <span className="px-2.5 py-0.5 text-[10px] tracking-wider uppercase font-semibold bg-[#8AE06C]/15 text-[#8AE06C] border border-[#8AE06C]/30">
              High-Contrast Readability
            </span>
          </div>
          <h1 className="text-2xl md:text-3xl font-extrabold tracking-tight">
            Aupulens ERP — Complete Charts Showcase
          </h1>
          <p className="text-xs text-[#757575] mt-1 max-w-3xl">
            Inspecting interactive Binance/TradingView line charts, discrete segmented brick bars, and branded architecture visualizations with 100% readability in both light &amp; dark mode.
          </p>
        </div>

        <div className="flex items-center gap-3">
          <Button
            variant="outline"
            size="sm"
            onClick={toggleTheme}
            className={cn(
              "text-xs font-mono h-9 gap-1.5 border shadow-sm transition-colors",
              isDark
                ? "bg-[#161616] border-[#272727] text-[#F2F2F2] hover:bg-[#272727]"
                : "bg-white border-[#e5e5e5] text-slate-800 hover:bg-slate-100"
            )}
          >
            {isDark ? <Sun className="w-3.5 h-3.5 text-[#F1DF38]" /> : <Moon className="w-3.5 h-3.5 text-[#A77DFF]" />}
            {isDark ? "Light Mode" : "Dark Mode"}
          </Button>

          <Button
            size="sm"
            onClick={() => {
              setDraggableChartType("bar");
              setShowDraggable(true);
            }}
            className="text-xs font-mono h-9 gap-1.5 bg-[#A77DFF] hover:bg-[#9260ff] text-white shadow-sm"
          >
            <Layers className="w-3.5 h-3.5" />
            Open Draggable Modal
          </Button>
        </div>
      </header>

      <main className="max-w-7xl mx-auto space-y-12">
        {/* ========================================================================= */}
        {/* 1. ENTERPRISE INTERACTIVE LINE CHART SHOWCASE                             */}
        {/* ========================================================================= */}
        <section className="space-y-4">
          <div className="flex items-center justify-between border-l-4 border-[#A77DFF] pl-3">
            <div>
              <h2 className="text-lg font-bold tracking-wide uppercase flex items-center gap-2">
                <LineChartIcon className="w-4 h-4 text-[#A77DFF]" />
                1. Enterprise Interactive Line Chart
              </h2>
              <p className="text-[11px] text-[#757575]">
                Features: <b>Mouse-wheel zoom in/out</b>, <b>drag-to-pan</b>, timeframe buttons (<b>7D, 14D, 30D, 90D, 180D, 1Y, ALL</b>), <b>custom days input</b>, double-click to reset, and real-time hover crosshairs.
              </p>
            </div>
            <span className="text-[10px] font-mono text-[#A77DFF] bg-[#A77DFF]/10 px-2 py-1 border border-[#A77DFF]/20">
              730-Day Historical Range
            </span>
          </div>

          <Card className={cn(
            "rounded-none border shadow-none overflow-hidden transition-colors",
            isDark ? "bg-[#0A0A0A] border-[#272727]" : "bg-white border-[#e5e5e5]"
          )}>
            <CardContent className="p-0">
              <TradingLineChart
                exactData={false}
                title="CONSOLIDATED REVENUE & CASHFLOW (2-YEAR TIMELINE)"
                metricLabel="Net Revenue"
                currencyPrefix="₹"
                colorTheme="white"
                isDark={isDark}
                height={460}
              />
            </CardContent>
          </Card>
        </section>

        {/* ========================================================================= */}
        {/* 2. 365-DAY DISCRETE SEGMENTED BRICK BAR CHART SHOWCASE                    */}
        {/* ========================================================================= */}
        <section className="space-y-4">
          <div className="flex items-center justify-between border-l-4 border-[#A77DFF] pl-3">
            <div>
              <h2 className="text-lg font-bold tracking-wide uppercase flex items-center gap-2">
                <BarChart3 className="w-4 h-4 text-[#A77DFF]" />
                2. 365-Day Daily Segmented Brick Bar Chart
              </h2>
              <p className="text-[11px] text-[#757575]">
                Tracks each of the 365 days individually. Features <b>mouse-wheel zoom in/out</b>, <b>drag-to-pan</b>, discrete horizontal brick slices, hover tooltips showing date and value, and ERP theme markers.
              </p>
            </div>
            <span className="text-[10px] font-mono text-[#A77DFF] bg-[#A77DFF]/10 px-2 py-1 border border-[#A77DFF]/20">
              365 Individual Daily Bricks
            </span>
          </div>

          <Card className={cn(
            "rounded-none border shadow-none p-4 transition-colors",
            isDark ? "bg-[#0A0A0A] border-[#272727]" : "bg-white border-[#e5e5e5]"
          )}>
            <DailyBrickBarChart
              metricLabel="Daily Throughput Units"
              valueKey="value"
              colorTheme="purple"
              isDark={isDark}
              yAxisFormatter={(v) => `${v.toLocaleString()} units`}
              tooltipValueFormatter={(v) => `${v.toLocaleString()} units`}
              height={300}
            />
          </Card>
        </section>

        {/* ========================================================================= */}
        {/* 5. CRM REPORTS CHARTS SHOWCASE                                            */}
        {/* ========================================================================= */}
        <section className="space-y-4">
          <div className="border-l-4 border-[#A77DFF] pl-3">
            <h2 className="text-lg font-bold tracking-wide uppercase flex items-center gap-2">
              <Activity className="w-4 h-4 text-[#A77DFF]" />
              5. CRM Intelligence &amp; Analytics Reports Charts
            </h2>
            <p className="text-[11px] text-[#757575]">
              Used on <code>/crm/reports</code>: Sales Pipeline Trend, Cumulative Revenue, Campaign ROI, Renewals, Support, Churn.
            </p>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <RevenueTrendChart />
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <CampaignROIChart />
            <UpcomingRenewalsChart />
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <SupportPerformanceChart />
            <div className={cn(
              "border p-6 flex flex-col justify-center items-center rounded-none shadow-sm transition-colors",
              isDark ? "bg-[#0A0A0A] border-[#272727] text-[#F2F2F2]" : "bg-white border-[#e5e5e5] text-slate-900"
            )}>
              <div className="w-full mb-3 text-left">
                <h3 className="text-lg font-bold uppercase">Customer Churn Risk Distribution</h3>
                <p className="text-[10px] text-[#757575] mt-0.5">Account health risk cohorts breakdown</p>
              </div>
              <ChurnRiskChart />
            </div>
          </div>
        </section>
      </main>

      {/* Floating Draggable Visualization Modal */}
      {showDraggable && (
        <DraggableVisualization
          isOpen={showDraggable}
          onClose={() => setShowDraggable(false)}
          data={[]}
          title="Draggable Chart Inspection Modal"
          chartType={draggableChartType}
          xAxisKey="date"
          dataKeys={[{ key: "value", name: "Movement Volume", color: "#7c3aed" }]}
        />
      )}
    </div>
  );
}
