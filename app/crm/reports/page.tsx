"use client";

import { useState } from "react";
import Link from "next/link";
import { Download, ArrowLeft } from "lucide-react";
import { motion } from "framer-motion";
import { Button } from "@/components/ui/button";
import { DashboardActionGroup, DASHBOARD_ACTION_BUTTON_CLASS, PAGE_EYEBROW_CLASS, PAGE_SUBTITLE_CLASS, PAGE_TITLE_CLASS } from "@/components/dashboard/DashboardActionGroup";
import { toast } from "sonner";
import * as xlsx from "xlsx";
import { PipelineCharts, RenewalRateChart } from "@/components/crm/CrmMetricCharts";
import { RevenueTrendChart } from "@/components/crm/RevenueTrendChart";
import { CampaignROIChart } from "@/components/crm/CampaignROIChart";
import { ChurnRiskChart } from "@/components/crm/ChurnRiskChart";
import { UpcomingRenewalsChart } from "@/components/crm/UpcomingRenewalsChart";
import { SupportPerformanceChart } from "@/components/crm/SupportPerformanceChart";
import { useThemeStore } from "@/store/themeStore";

// Real data sources wired up across all CRM analytics & reports
const SUPPORTED_REPORTS = new Set(["pipeline", "revenue", "campaign", "churn", "renewals", "support"]);

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  URL.revokeObjectURL(url);
  document.body.removeChild(a);
}

async function rowsToFile(rows: Record<string, any>[], filename: string, format: "csv" | "xlsx") {
  if (format === "csv") {
    const headers = Object.keys(rows[0] || {});
    const csv = [
      headers.join(","),
      ...rows.map((r) => headers.map((h) => `"${String(r[h] ?? "").replace(/"/g, '""')}"`).join(",")),
    ].join("\n");
    downloadBlob(new Blob([csv], { type: "text/csv" }), `${filename}.csv`);
  } else {
    const { objectsToStyledXlsx, XLSX_MIME } = await import("@/lib/export/styledWorkbook");
    const title = filename.replace(/[-_]+/g, " ").replace(/\b\w/g, (m) => m.toUpperCase());
    const buffer = await objectsToStyledXlsx({ title, sheetName: "Report", rows });
    downloadBlob(
      new Blob([buffer as BlobPart], { type: XLSX_MIME }),
      `${filename}.xlsx`,
    );
  }
}

export default function ReportsBuilderPage() {
  const theme = useThemeStore((state) => state.theme);
  const isDark = theme !== "light";
  const [reportType, setReportType] = useState("pipeline");
  const [isExporting, setIsExporting] = useState(false);

  const handleExport = async (format: "csv" | "xlsx") => {
    if (!SUPPORTED_REPORTS.has(reportType)) {
      toast.info("This report type isn't available to export yet.");
      return;
    }

    setIsExporting(true);
    try {
      if (reportType === "pipeline" || reportType === "revenue") {
        // Both backed by the existing, working opportunities export engine —
        // "revenue" maps to its forecast breakdown (pipeline/best-case/
        // likely/closed revenue), the closest real equivalent to a trend.
        const res = await fetch("/api/crm/opportunities/export", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            format,
            scope: "all",
            reportType: reportType === "pipeline" ? "pipeline" : "forecast",
          }),
        });
        if (!res.ok) throw new Error("Export failed");
        const blob = await res.blob();
        downloadBlob(blob, `${reportType === "pipeline" ? "Pipeline" : "Revenue"}_Report_${new Date().toISOString().split("T")[0]}.${format}`);
      } else if (reportType === "churn") {
        const res = await fetch("/api/crm/churn");
        const json = await res.json();
        const summary = json.data;
        const rows = [
          { Metric: "Low Risk Accounts", Value: summary.low },
          { Metric: "Medium Risk Accounts", Value: summary.medium },
          { Metric: "High Risk Accounts", Value: summary.high },
          { Metric: "Critical Risk Accounts", Value: summary.critical },
          ...summary.criticalAccounts.map((a: any) => ({
            Metric: `Critical: ${a.company_name}`,
            Value: a.score,
          })),
        ];
        await rowsToFile(rows, `Churn_Risk_Report_${new Date().toISOString().split("T")[0]}`, format);
      } else if (reportType === "renewals") {
        const res = await fetch("/api/crm/renewals");
        const json = await res.json();
        const summary = json.data;
        const rows = [
          { Metric: "Expiring in 7 days", Value: summary.expiring7 },
          { Metric: "Expiring in 30 days", Value: summary.expiring30 },
          { Metric: "Expiring in 60 days", Value: summary.expiring60 },
          { Metric: "Expiring in 90 days", Value: summary.expiring90 },
          { Metric: "Expired but still active", Value: summary.expiredActive },
          { Metric: "Renewal Pipeline Value (90 days)", Value: summary.renewalPipelineValue90Days },
        ];
        await rowsToFile(rows, `Renewals_Report_${new Date().toISOString().split("T")[0]}`, format);
      } else if (reportType === "campaign") {
        const res = await fetch("/api/crm/reports/roi-trend");
        const json = await res.json();
        const pts = json.data?.points || [];
        const rows = pts.map((p: any) => ({
          Date: p.date,
          "Cumulative Budget": p.cumulativeBudget,
          "Cumulative Revenue": p.cumulativeRevenue,
          "ROI Percentage": `${p.roiPercentage}%`,
        }));
        await rowsToFile(rows, `Campaign_ROI_Report_${new Date().toISOString().split("T")[0]}`, format);
      } else if (reportType === "support") {
        const res = await fetch("/api/crm/reports/support-performance");
        const json = await res.json();
        const items = Array.isArray(json.data)
          ? json.data
          : Array.isArray(json.data?.channels)
            ? json.data.channels
            : [];
        const rows = items.map((d: any) => ({
          Channel: d.channel,
          "Resolved Tickets": d.tickets,
          "Avg Resolution Time (min)": d.time,
        }));
        await rowsToFile(rows, `Support_Performance_Report_${new Date().toISOString().split("T")[0]}`, format);
      }
      toast.success(`Report exported as ${format.toUpperCase()}`);
    } catch {
      toast.error("Failed to export report");
    } finally {
      setIsExporting(false);
    }
  };

  const handleSaveReport = () => {
    toast.info("Saved reports aren't available yet — export the report instead.");
  };

  const reports = [
    { id: "pipeline", name: "Sales Pipeline" },
    { id: "revenue", name: "Revenue Trend" },
    { id: "campaign", name: "Campaign ROI" },
    { id: "churn", name: "Churn Risk" },
    { id: "renewals", name: "Upcoming Renewals" },
    { id: "support", name: "Support Performance" },
  ];

  return (
    <div className="space-y-8 max-w-7xl mx-auto font-mono">
      {/* Header Toolbar (matching UI Kit page header pattern) */}
      <div className="flex flex-col gap-5 border-b border-border pb-6 xl:flex-row xl:items-center xl:justify-between">
        <div className="min-w-0 flex-1 max-w-xl">
          <p className={PAGE_EYEBROW_CLASS}>CRM · Reports &amp; Analytics</p>
          <h1 className={PAGE_TITLE_CLASS}>CRM Analytics &amp; Reports</h1>
          <p className={PAGE_SUBTITLE_CLASS}>
            Pipeline velocity, churn prediction, and revenue retention analysis.
          </p>
        </div>

        <DashboardActionGroup count={3}>
          <Button
            asChild
            variant="outline"
            size="sm"
            className={DASHBOARD_ACTION_BUTTON_CLASS}
          >
            <Link href="/crm/dashboard">
              <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
              Back to Dashboard
            </Link>
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={isExporting}
            onClick={() => handleExport("csv")}
            className={DASHBOARD_ACTION_BUTTON_CLASS}
          >
            <Download className="h-3.5 w-3.5 shrink-0" />
            Export CSV
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={isExporting}
            onClick={() => handleExport("xlsx")}
            className={DASHBOARD_ACTION_BUTTON_CLASS}
          >
            <Download className="h-3.5 w-3.5 shrink-0" />
            Export XLSX
          </Button>
        </DashboardActionGroup>
      </div>

      {/* Horizontal tabs selector */}
      <div className="flex gap-8 border-b border-border overflow-x-auto">
        {reports.map((r) => (
          <button
            key={r.id}
            onClick={() => setReportType(r.id)}
            className={`pb-3 font-mono text-[11px] uppercase tracking-wider transition-colors relative whitespace-nowrap flex items-center gap-2 ${
              reportType === r.id
                ? 'text-foreground font-medium'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {r.name}
            {!SUPPORTED_REPORTS.has(r.id) && (
              <span className="text-[9px] uppercase px-1 py-0.2 bg-muted text-muted-foreground border border-border">Soon</span>
            )}
            {reportType === r.id && (
              <motion.span
                layoutId="crm-reports-active-tab"
                className="absolute inset-x-0 bottom-0 h-[2px] bg-foreground"
                transition={{ type: "spring", stiffness: 450, damping: 36, mass: 0.7 }}
              />
            )}
          </button>
        ))}
      </div>

      {/* Full-width visualization area */}
      <div className="w-full transition-all duration-300">
        {reportType === "pipeline" && <PipelineCharts />}
        {reportType === "revenue" && <RevenueTrendChart />}
        {reportType === "campaign" && <CampaignROIChart />}
        {reportType === "churn" && <ChurnRiskChart />}
        {reportType === "renewals" && (
          <div className="space-y-6">
            <RenewalRateChart />
            <UpcomingRenewalsChart />
          </div>
        )}
        {reportType === "support" && <SupportPerformanceChart />}
      </div>
    </div>
  );
}
