"use client";
import { cachedFetch } from "@/lib/api/cachedFetch";

import { useEffect, useState, useCallback } from "react";
import dynamic from "next/dynamic";
import { useSession } from "next-auth/react";
import { useRouter } from "next/navigation";
import { usePageRefresh } from "@/lib/hooks/usePageRefresh";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import {
  BarChart3,
  Users,
  Building2,
  Clock,
  CalendarDays,
  TrendingUp,
  Download,
  IndianRupee,
} from "lucide-react";
import { CanonicalCategoricalChart } from "@/components/charts/CanonicalCategoricalChart";
import { PayrollCharts } from "@/components/charts/OperationsCharts";
import { formatMoney } from "@/lib/format/money";

const AnalyticsExplorerChart = dynamic(
  () => import("@/components/charts/AnalyticsExplorerChart").then((m) => m.AnalyticsExplorerChart),
  { ssr: false, loading: () => <Skeleton className="h-[640px] w-full rounded-none" /> },
);

export default function HRReportsPage() {
  const { status } = useSession();
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<any>(null);

  const load = useCallback(async () => {
    try {
      setLoading(true);
      const res = await cachedFetch("/api/hr/summary");
      if (!res.ok) throw new Error(`HR summary ${res.status}`);
      const json = await res.json();
      setData(json);
    } catch {
      toast.error("We couldn't load the report data. Please refresh the page.");
    } finally {
      setLoading(false);
    }
  }, []);

  usePageRefresh(load);

  useEffect(() => {

    if (status === "authenticated") load();
  }, [status, router, load]);

  const [exporting, setExporting] = useState<string | null>(null);

  // Downloads a presentation-ready .xlsx generated on the server straight from
  // the database, so the file always matches the source records.
  const exportReport = async (type: string, label: string) => {
    setExporting(type);
    try {
      const res = await fetch(`/api/hr/reports/export?type=${type}`);
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "We couldn't generate this report. Please try again.");
      }
      const blob = await res.blob();
      const disposition = res.headers.get("Content-Disposition") || "";
      const name = /filename="([^"]+)"/.exec(disposition)?.[1] || `${type}-report.xlsx`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      toast.success(`${label} exported`);
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setExporting(null);
    }
  };

  const reportCards = [
    { type: "headcount", title: "Headcount Report", description: "Employees by lifecycle status", icon: Users, color: "text-blue-500" },
    { type: "departments", title: "Department Distribution", description: "Employee count by department", icon: Building2, color: "text-green-500" },
    { type: "attendance", title: "Attendance Summary", description: "Today's attendance breakdown", icon: Clock, color: "text-amber-500" },
    { type: "leave", title: "Leave Summary", description: "Leave requests by type and status", icon: CalendarDays, color: "text-purple-500" },
    { type: "payroll", title: "Payroll Summary", description: "This month's payroll, employee by employee", icon: IndianRupee, color: "text-emerald-500" },
    { type: "hires", title: "Recent Hires", description: "Employees who joined in the last 90 days", icon: TrendingUp, color: "text-cyan-500" },
    { type: "employees", title: "Employee Directory", description: "Complete employee list with contact and salary details", icon: Users, color: "text-rose-500" },
  ].map((c) => ({ ...c, action: () => exportReport(c.type, c.title) }));

  return (
      <div className="p-4 sm:p-6 lg:p-8 space-y-6 sm:space-y-8 min-w-0 max-w-full">
        <div>
          <h1 className="font-sans text-3xl sm:text-4xl font-normal leading-tight tracking-[-0.04em] text-foreground">HR Reports</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Generate and export HR analytics and reports
          </p>
        </div>

        {loading ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-40 w-full" />
            ))}
          </div>
        ) : (
          <>
            {/* Overview Stats */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
              <Card className="border-border/40">
                <CardContent className="p-4 text-center">
                  <p className="text-3xl font-black font-sans tabular-nums">{data?.stats?.totalEmployees || 0}</p>
                  <p className="text-xs text-muted-foreground">Total Employees</p>
                </CardContent>
              </Card>
              <Card className="border-border/40">
                <CardContent className="p-4 text-center">
                  <p className="text-3xl font-black font-sans tabular-nums text-green-600">{data?.stats?.activeEmployees || 0}</p>
                  <p className="text-xs text-muted-foreground">Active</p>
                </CardContent>
              </Card>
              <Card className="border-border/40">
                <CardContent className="p-4 text-center">
                  <p className="text-3xl font-black font-sans tabular-nums">{data?.stats?.totalDepartments || 0}</p>
                  <p className="text-xs text-muted-foreground">Departments</p>
                </CardContent>
              </Card>
              <Card className="border-border/40">
                <CardContent className="p-4 text-center">
                  <p className="text-3xl font-black font-sans tabular-nums text-primary">₹{formatMoney(data?.payrollSummary?.totalGross || data?.stats?.monthlyPayroll || 0, { style: "axis" })}</p>
                  <p className="text-xs text-muted-foreground">Monthly Payroll</p>
                </CardContent>
              </Card>
            </div>

            {/* CH-10: payroll cost (posted payroll journals) and headcount from the metrics layer */}
            <PayrollCharts />

            {/* Attendance & Shift Velocity Chart (Canonical AnalyticsExplorerChart) */}
            {data?.dailyAttendance && data.dailyAttendance.length > 0 && (
              <div className="space-y-3 font-mono">
                <div className="border-b border-border pb-3">
                  <h2 className="font-sans text-2xl tracking-[-0.05em] text-foreground">
                    Daily Shift Attendance &amp; Active Check-In Velocity
                  </h2>
                  <p className="mt-1 font-mono text-[13px] text-muted-foreground">
                    High-frequency time-clock tracking employee attendance consistency across factory &amp; corporate divisions. Scroll to zoom, drag to pan.
                  </p>
                </div>

                <AnalyticsExplorerChart
                  defaultType="area"
                  data={data.dailyAttendance.map((d: any) => ({ date: d.date, value: d.count }))}
                  metricLabel="Checked-In Staff"
                  currencyPrefix=""
                />
              </div>
            )}

            {/* Department Distribution (Canonical Categorical Explorer) */}
            {data?.departmentDistribution && data.departmentDistribution.length > 0 && (
              <CanonicalCategoricalChart
                title="Department Headcount Distribution"
                subtitle="Active staffing allocation across organizational divisions"
                data={data.departmentDistribution.map((d: any) => ({
                  department: d.departmentName || d._id || "Unassigned",
                  count: d.count || 0,
                }))}
                xAxisKey="department"
                series={[{ key: "count", name: "Employees", color: "#6CADF5", unit: " staff" }]}
                defaultType="area"
                metricLabel="Total Staff"
                emptyMessage="No Department Records Found"
              />
            )}

            {/* Report Cards */}
            <div>
              <h2 className="text-sm font-bold text-muted-foreground uppercase mb-4">Export Reports</h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {reportCards.map((report, idx) => {
                  const Icon = report.icon;
                  return (
                    <Card key={idx} className="border-border/40 hover:shadow-md transition-shadow">
                      <CardContent className="p-5">
                        <div className="flex items-start gap-3">
                          <Icon className={`h-8 w-8 ${report.color}`} />
                          <div className="flex-1">
                            <h3 className="font-bold text-foreground">{report.title}</h3>
                            <p className="text-xs text-muted-foreground mt-1">{report.description}</p>
                          </div>
                        </div>
                        <Button size="sm" variant="outline" className="mt-4 w-full gap-2" onClick={report.action} disabled={exporting !== null}>
                          <Download className="h-3.5 w-3.5" />
                          {exporting === report.type ? "Preparing…" : "Export Excel"}
                        </Button>
                      </CardContent>
                    </Card>
                  );
                })}
              </div>
            </div>
          </>
        )}
      </div>
  );
}
