"use client";

import { useEffect, useLayoutEffect, useState, useMemo, useCallback } from "react";
import dynamic from "next/dynamic";
import { Skeleton } from "@/components/ui/skeleton";
import { useSession } from "next-auth/react";
import Link from "next/link";
import { cachedFetch, peekCachedJson } from "@/lib/api/cachedFetch";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  DashboardActionGroup,
  DASHBOARD_ACTION_BUTTON_CLASS,
  PAGE_EYEBROW_CLASS,
  PAGE_SUBTITLE_CLASS,
  PAGE_TITLE_CLASS,
} from "@/components/dashboard/DashboardActionGroup";
import { Badge } from "@/components/ui/badge";
import {
  Users,
  UserPlus,
  Calendar,
  DollarSign,
  Building2,
  Clock,
  TrendingUp,
  ArrowRight,
  CheckCircle2,
  AlertCircle,
  FileCheck,
  Briefcase,
  ShieldCheck,
  CalendarCheck,
} from "lucide-react";
import { CanonicalDonutChart } from "@/components/charts/CanonicalDonutChart";
import { StatCard } from "@/components/finance/StatCard";
import { useThemeStore } from "@/store/themeStore";
import { BRAND_COLORS, BRAND_ACCENT_PALETTE } from "@/lib/constants/brandColors";
import { cn } from "@/lib/utils";
import { PayrollCharts } from "@/components/charts/OperationsCharts";
import { formatMoney } from "@/lib/format/money";

export default function HRDashboardPage() {
  const { data: session } = useSession();
  const { theme } = useThemeStore();
  const isDark = theme !== "light";

  const [summaryData, setSummaryData] = useState<any>(null);
  const [pendingLeavesList, setPendingLeavesList] = useState<any[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const useClientLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

  useClientLayoutEffect(() => {
    const cachedSummary = peekCachedJson<any>("/api/hr/summary");
    const cachedLeave = peekCachedJson<any>("/api/hr/leave?status=pending&limit=5");
    if (cachedSummary || cachedLeave) {
      if (cachedSummary) setSummaryData(cachedSummary);
      if (cachedLeave) setPendingLeavesList(cachedLeave.leaveRequests || cachedLeave.leaves || []);
      setIsLoading(false);
    }
  }, []);

  const fetchHRData = useCallback(async () => {
    const hasWarm = Boolean(peekCachedJson("/api/hr/summary"));
    try {
      if (!hasWarm) {
        setIsLoading(true);
      }
      const [sumRes, leaveRes] = await Promise.all([
        cachedFetch("/api/hr/summary"),
        cachedFetch("/api/hr/leave?status=pending&limit=5"),
      ]);

      if (sumRes.ok) {
        const d = await sumRes.json();
        setSummaryData(d);
      }
      if (leaveRes.ok) {
        const ld = await leaveRes.json();
        setPendingLeavesList(ld.leaveRequests || ld.leaves || []);
      }
    } catch (e) {
      console.error("Failed to fetch HR dashboard data", e);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchHRData();
  }, [fetchHRData]);

  const totalEmployees = summaryData?.stats?.totalEmployees || 0;
  const activeEmployees = summaryData?.stats?.activeEmployees || 0;
  const onboardingEmployees = summaryData?.stats?.onboardingEmployees || 0;
  const exitedLast30Days = summaryData?.stats?.exitedLast30Days || 0;
  const presentToday = summaryData?.todayAttendance?.present || 0;
  const onLeaveToday = summaryData?.todayAttendance?.on_leave || 0;
  const todayAttendanceRate = activeEmployees > 0 ? Number(((presentToday / activeEmployees) * 100).toFixed(1)) : 0;
  const pendingLeavesCount = summaryData?.stats?.pendingLeaves || 0;
  const monthlyGrossPayroll = summaryData?.payrollSummary?.totalGross || 0;
  const monthlyNetPayroll = summaryData?.payrollSummary?.totalNet || 0;
  const totalDepartments = summaryData?.stats?.totalDepartments || 0;
  const attritionRate = totalEmployees > 0 ? Number(((exitedLast30Days / totalEmployees) * 100).toFixed(1)) : 0;

  const hrStats = {
    totalEmployees,
    activeEmployees,
    onboardingEmployees,
    todayAttendanceRate,
    presentToday,
    onLeaveToday,
    pendingLeavesCount,
    monthlyGrossPayroll,
    monthlyNetPayroll,
    attritionRate,
    exitedLast30Days,
    totalDepartments,
    openJobRequisitions: 0,
  };

  const departmentDistribution = useMemo(() => {
    if (!summaryData?.departmentDistribution?.length) return [];
    return summaryData.departmentDistribution.map((d: any) => ({
      name: d.departmentName,
      value: d.count,
    }));
  }, [summaryData]);

  const recentHires = useMemo(() => {
    if (!summaryData?.recentHires?.length) return [];
    return summaryData.recentHires.map((h: any) => ({
      code: h.employeeCode || "EMP",
      name: `${h.firstName || ""} ${h.lastName || ""}`.trim() || "Employee",
      designation: h.designation || "Staff",
      department: h.department || "General",
      joiningDate: h.dateOfJoining ? new Date(h.dateOfJoining).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "Recent",
      status: h.lifecycleStatus === "active" ? "Active (Onboarded)" : (h.lifecycleStatus || "Active"),
    }));
  }, [summaryData]);

  const dailyAttendance = useMemo(() => {
    return summaryData?.dailyAttendance || [];
  }, [summaryData]);

  const pendingLeaveRequests = useMemo(() => {
    if (!pendingLeavesList.length) return [];
    return pendingLeavesList.map((req: any) => ({
      id: req._id || req.id,
      name: req.employee ? `${req.employee.firstName || ""} ${req.employee.lastName || ""}`.trim() : (req.employeeName || "Employee"),
      department: req.employee?.department?.name || req.department || "Staff",
      type: req.leaveType || req.type || "Leave",
      period: `${req.startDate ? new Date(req.startDate).toLocaleDateString("en-IN", { day: "2-digit", month: "short" }) : ""} - ${req.endDate ? new Date(req.endDate).toLocaleDateString("en-IN", { day: "2-digit", month: "short" }) : ""}`,
      reason: req.reason || "Personal",
      appliedOn: req.createdAt ? new Date(req.createdAt).toLocaleDateString("en-IN", { day: "2-digit", month: "short" }) : "Recent",
    }));
  }, [pendingLeavesList]);

  const formatCurrency = (val: number) => `₹${formatMoney(val)}`;

  return (
    <div className="space-y-6 min-w-0 max-w-full font-mono">
      {/* Page Header */}
      <div className="flex flex-col gap-5 pb-6 border-b border-border xl:flex-row xl:items-center xl:justify-between">
        <div className="min-w-0 flex-1 max-w-xl space-y-1">
          <span className={PAGE_EYEBROW_CLASS}>
            Workforce Intelligence
          </span>
          <h1 className={PAGE_TITLE_CLASS}>
            HR & Workforce Dashboard
          </h1>
          <p className={PAGE_SUBTITLE_CLASS}>
            Real-time human capital analytics tracking headcount, daily shift attendance, payroll disbursement, and leave approvals.
          </p>
        </div>

        <DashboardActionGroup count={3}>
          <Button asChild size="sm" className={DASHBOARD_ACTION_BUTTON_CLASS}>
            <Link href="/hr/employees">
              <UserPlus className="h-3.5 w-3.5 shrink-0" />
              Add Employee
            </Link>
          </Button>
          <Button asChild variant="outline" size="sm" className={DASHBOARD_ACTION_BUTTON_CLASS}>
            <Link href="/hr/payroll">
              <DollarSign className="h-3.5 w-3.5 shrink-0" />
              Run Payroll
            </Link>
          </Button>
          <Button asChild variant="outline" size="sm" className={DASHBOARD_ACTION_BUTTON_CLASS}>
            <Link href="/hr/leave">
              <Calendar className="h-3.5 w-3.5 shrink-0" />
              Leave Approvals
            </Link>
          </Button>
        </DashboardActionGroup>
      </div>

      {/* 4 Primary HR KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 items-stretch">
        <StatCard
          className="chart-animate-in chart-delay-1"
          title="Total Workforce"
          value={`${hrStats.totalEmployees} Members`}
          icon={Users}
          accentColor="primary"
          subtitle={`${hrStats.onboardingEmployees} currently onboarding`}
          bottomRight={
            <span className="border border-sky-500/25 bg-sky-500/10 text-sky-400 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap">
              {hrStats.activeEmployees} active
            </span>
          }
        />
        <StatCard
          className="chart-animate-in chart-delay-2"
          title="Today's Attendance Rate"
          value={`${hrStats.todayAttendanceRate}%`}
          icon={CalendarCheck}
          accentColor="success"
          subtitle={`${hrStats.presentToday} checked in · ${hrStats.onLeaveToday} on leave`}
          bottomRight={
            <span className="border border-emerald-500/25 bg-emerald-500/10 text-emerald-500 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap">
              Today
            </span>
          }
        />
        <StatCard
          className="chart-animate-in chart-delay-3"
          title="Monthly Payroll Disbursement"
          value={formatCurrency(hrStats.monthlyNetPayroll)}
          icon={DollarSign}
          accentColor="primary"
          subtitle={`Gross: ${formatCurrency(hrStats.monthlyGrossPayroll)}`}
          bottomRight={
            <span className="border border-sky-500/25 bg-sky-500/10 text-sky-400 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap">
              Net Pay
            </span>
          }
        />
        <StatCard
          className="chart-animate-in chart-delay-4"
          title="30-Day Attrition Rate"
          value={`${hrStats.attritionRate}%`}
          icon={ShieldCheck}
          accentColor="warning"
          subtitle={`${hrStats.pendingLeavesCount} pending approvals · ${hrStats.exitedLast30Days} departed`}
          bottomRight={
            <span className="border border-amber-500/25 bg-amber-500/10 text-amber-500 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap">
              30d Rate
            </span>
          }
        />
      </div>

      {/* CH-10: payroll cost from posted payroll journals and headcount (metrics layer) */}
      <PayrollCharts />

      {/* Section 2 & 3: Balanced Two-Column Operational & Queue Layout */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left Column: Compact Quick Operations + Pending Leave Approvals stacked naturally */}
        <div className="lg:col-span-7 flex flex-col gap-6">
          <Card className="border border-border shadow-none rounded-none bg-card">
            <CardHeader className="p-5 border-b border-border/60">
              <CardTitle className="text-base font-semibold tracking-tight">Quick Operations & Actions</CardTitle>
              <p className="text-xs text-muted-foreground mt-0.5">
                Core employee lifecycles, attendance logging, leave approvals, and analytics.
              </p>
            </CardHeader>
            <CardContent className="p-5 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Link
                  href="/hr/onboarding"
                  className="p-3.5 border border-border/50 hover:bg-muted/30 transition-colors group flex items-center justify-between"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-9 h-9 shrink-0 rounded-none bg-blue-500/10 border border-blue-500/20 flex items-center justify-center">
                      <UserPlus className="w-4 h-4 text-blue-400" />
                    </div>
                    <div className="min-w-0">
                      <div className="font-semibold text-xs text-foreground">Onboard Staff</div>
                      <div className="text-[11px] text-muted-foreground">New employee profile</div>
                    </div>
                  </div>
                  <ArrowRight className="w-4 h-4 shrink-0 text-muted-foreground group-hover:translate-x-1 transition-transform" />
                </Link>

                <Link
                  href="/hr/attendance"
                  className="p-3.5 border border-border/50 hover:bg-muted/30 transition-colors group flex items-center justify-between"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-9 h-9 shrink-0 rounded-none bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center">
                      <CalendarCheck className="w-4 h-4 text-emerald-400" />
                    </div>
                    <div className="min-w-0">
                      <div className="font-semibold text-xs text-foreground">Attendance</div>
                      <div className="text-[11px] text-muted-foreground">Shifts &amp; time clock</div>
                    </div>
                  </div>
                  <ArrowRight className="w-4 h-4 shrink-0 text-muted-foreground group-hover:translate-x-1 transition-transform" />
                </Link>

                <Link
                  href="/hr/leave"
                  className="p-3.5 border border-border/50 hover:bg-muted/30 transition-colors group flex items-center justify-between"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-9 h-9 shrink-0 rounded-none bg-yellow-500/10 border border-yellow-500/20 flex items-center justify-center">
                      <Calendar className="w-4 h-4 text-yellow-400" />
                    </div>
                    <div className="min-w-0">
                      <div className="font-semibold text-xs text-foreground">Leave Requests</div>
                      <div className="text-[11px] text-muted-foreground">{hrStats.pendingLeavesCount} pending sign-off</div>
                    </div>
                  </div>
                  <ArrowRight className="w-4 h-4 shrink-0 text-muted-foreground group-hover:translate-x-1 transition-transform" />
                </Link>

                <Link
                  href="/hr/payroll"
                  className="p-3.5 border border-border/50 hover:bg-muted/30 transition-colors group flex items-center justify-between"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-9 h-9 shrink-0 rounded-none bg-purple-500/10 border border-purple-500/20 flex items-center justify-center">
                      <DollarSign className="w-4 h-4 text-purple-400" />
                    </div>
                    <div className="min-w-0">
                      <div className="font-semibold text-xs text-foreground">Payroll Runs</div>
                      <div className="text-[11px] text-muted-foreground">Salary disbursements</div>
                    </div>
                  </div>
                  <ArrowRight className="w-4 h-4 shrink-0 text-muted-foreground group-hover:translate-x-1 transition-transform" />
                </Link>
              </div>

              {/* Attendance Velocity Banner linking to HR Reports */}
              <div className="p-3.5 border border-border/40 bg-muted/10 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="w-2 h-2 rounded-full bg-positive animate-pulse shrink-0" />
                  <div className="text-xs">
                    <span className="font-semibold text-foreground">Shift Attendance Velocity: </span>
                    <span className="text-muted-foreground">Daily check-ins &amp; overtime metrics visualized.</span>
                  </div>
                </div>
                <Button asChild size="sm" variant="outline" className="text-xs font-mono h-8 border-border/60 shrink-0 rounded-none">
                  <Link href="/hr/reports">
                    View in Reports <ArrowRight className="w-3.5 h-3.5 ml-1" />
                  </Link>
                </Button>
              </div>
            </CardContent>
          </Card>

          {/* Pending Leave Approvals Queue paired directly beneath Quick Operations */}
          <Card className="border border-border shadow-none rounded-none bg-card">
            <CardHeader className="p-5 border-b border-border/60 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <CardTitle className="text-base font-bold flex items-center gap-2">
                  <Calendar className="w-4 h-4 text-yellow-500" /> Pending Leave Approvals Queue
                </CardTitle>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Awaiting manager sign-off for upcoming scheduled time off.
                </p>
              </div>
              <Button
                asChild
                variant="outline"
                size="sm"
                className="text-xs font-mono h-8 border-border/60 self-start sm:self-auto rounded-none"
              >
                <Link href="/hr/leave">All Leaves ({hrStats.pendingLeavesCount})</Link>
              </Button>
            </CardHeader>
            <CardContent className="p-0">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs font-mono min-w-[500px] whitespace-nowrap">
                  <thead className="border-b border-border/60 text-muted-foreground bg-muted/20 whitespace-nowrap">
                    <tr>
                      <th className="p-3 pl-5">Employee / Dept</th>
                      <th className="p-3">Type</th>
                      <th className="p-3">Duration</th>
                      <th className="p-3 pr-5 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/40">
                    {pendingLeaveRequests.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="p-8 text-center text-muted-foreground text-xs font-mono">
                          No pending leave approvals
                        </td>
                      </tr>
                    ) : (
                      pendingLeaveRequests.map((req, i) => (
                        <tr key={i} className="hover:bg-muted/10 transition-colors">
                          <td className="p-3 pl-5">
                            <div className="font-bold text-foreground">{req.name}</div>
                            <div className="text-[10px] text-muted-foreground">{req.department}</div>
                          </td>
                          <td className="p-3 text-muted-foreground">{req.type}</td>
                          <td className="p-3">
                            <div className="font-semibold text-foreground">{req.period}</div>
                            <div className="text-[10px] text-muted-foreground truncate max-w-[120px]">
                              {req.reason}
                            </div>
                          </td>
                          <td className="p-3 pr-5 text-right">
                            <div className="flex items-center justify-end gap-1.5">
                              <Button
                                size="sm"
                                className="h-7 text-[10px] font-mono bg-emerald-600 hover:bg-emerald-700 text-white"
                                asChild
                              >
                                <Link href="/hr/leave">Approve</Link>
                              </Button>
                            </div>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </CardContent>
          </Card>
        </div>

        {/* Right Column: Headcount Donut + Recent Hires & Onboarding Pipeline stacked naturally */}
        <div className="lg:col-span-5 flex flex-col gap-6">
          <Card className="border border-border shadow-none rounded-none flex flex-col justify-between bg-card">
            <CardHeader className="p-5 border-b border-border flex flex-row items-center justify-between">
              <div>
                <CardTitle className="text-xs uppercase tracking-wider font-mono text-muted-foreground">
                  Headcount by Department
                </CardTitle>
                <p className="text-[11px] text-muted-foreground font-mono mt-0.5">
                  Top departments shown with remaining teams grouped under Others.
                </p>
              </div>
              <Badge variant="outline" className="font-mono text-[10px] px-2 py-0.5 rounded-none border-border">
                {departmentDistribution.length} Depts
              </Badge>
            </CardHeader>
            <CardContent className="p-5 flex-1 flex flex-col justify-center">
              {departmentDistribution.length > 0 ? (
                <CanonicalDonutChart
                  data={departmentDistribution}
                  totalLabel="Staff"
                  currencyPrefix=""
                  layout="stacked"
                />
              ) : (
                <div className="h-[220px] flex items-center justify-center text-xs font-mono text-muted-foreground">
                  No department distribution records
                </div>
              )}
            </CardContent>
          </Card>

          <Card className="border border-border shadow-none rounded-none bg-card">
            <CardHeader className="p-5 border-b border-border/60 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <CardTitle className="text-base font-bold flex items-center gap-2">
                  <UserPlus className="w-4 h-4 text-positive" /> Recent Hires &amp; Onboarding Pipeline
                </CardTitle>
                <p className="text-xs text-muted-foreground mt-0.5">
                  New talent joined across enterprise departments within the last 14 days.
                </p>
              </div>
              <Button
                asChild
                variant="outline"
                size="sm"
                className="text-xs font-mono h-8 border-border/60 self-start sm:self-auto rounded-none"
              >
                <Link href="/hr/onboarding">View Pipeline</Link>
              </Button>
            </CardHeader>
            <CardContent className="p-0">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs font-mono min-w-[420px] whitespace-nowrap">
                  <thead className="border-b border-border/60 text-muted-foreground bg-muted/20 whitespace-nowrap">
                    <tr>
                      <th className="p-3 pl-5">Member / Role</th>
                      <th className="p-3">Department</th>
                      <th className="p-3">Joined</th>
                      <th className="p-3 pr-5 text-right">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/40">
                    {recentHires.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="p-8 text-center text-muted-foreground text-xs font-mono">
                          No recent hires recorded for this organization
                        </td>
                      </tr>
                    ) : (
                      recentHires.map((hire, i) => (
                        <tr key={i} className="hover:bg-muted/10 transition-colors">
                          <td className="p-3 pl-5">
                            <div className="font-bold text-foreground">{hire.name}</div>
                            <div className="text-[10px] text-muted-foreground">{hire.designation}</div>
                          </td>
                          <td className="p-3 text-muted-foreground">{hire.department}</td>
                          <td className="p-3 text-muted-foreground">{hire.joiningDate}</td>
                          <td className="p-3 pr-5 text-right">
                            <Badge
                              variant="outline"
                              className={cn(
                                "font-mono text-[10px]",
                                hire.status.includes("Active")
                                  ? "border-emerald-500/30 text-emerald-600 dark:text-emerald-400 bg-emerald-500/10"
                                  : "border-blue-500/30 text-blue-600 dark:text-blue-400 bg-blue-500/10"
                              )}
                            >
                              {hire.status}
                            </Badge>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
