"use client";

import { useCallback, useEffect, useLayoutEffect, useState, useMemo } from "react";
import dynamic from "next/dynamic";
import { Skeleton } from "@/components/ui/skeleton";
import { useSession, signOut } from "next-auth/react";
import Link from "next/link";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { projectsSidebarConfig } from "@/config/sidebar/projects";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { StatCard } from "@/components/admin/StatCard";
import { Button } from "@/components/ui/button";
import {
  DashboardActionGroup,
  DASHBOARD_ACTION_BUTTON_CLASS,
  PAGE_SUBTITLE_CLASS,
  PAGE_TITLE_CLASS,
} from "@/components/dashboard/DashboardActionGroup";
import { Badge } from "@/components/ui/badge";
import {
  FolderKanban,
  CheckCircle2,
  AlertTriangle,
  Clock,
  TrendingUp,
  ArrowRight,
  Plus,
  Activity,
  Layers,
  Calendar,
  DollarSign,
  Users,
  Target,
  ShieldAlert,
} from "lucide-react";
import { businessDate } from "@/lib/accounting/reportDate";
import { CanonicalDonutChart } from "@/components/charts/CanonicalDonutChart";
import { ProjectRateCharts } from "@/components/charts/OperationsCharts";
import { useThemeStore } from "@/store/themeStore";
import { BRAND_COLORS, BRAND_ACCENT_PALETTE } from "@/lib/constants/brandColors";
import { cn } from "@/lib/utils";
import { cachedFetch, peekCachedJson } from "@/lib/api/cachedFetch";

const AnalyticsExplorerChart = dynamic(
  () => import("@/components/charts/AnalyticsExplorerChart").then((m) => m.AnalyticsExplorerChart),
  { ssr: false, loading: () => <Skeleton className="h-[480px] w-full rounded-none" /> },
);

export default function ProjectsDashboardPage() {
  const { data: session } = useSession();
  const { theme } = useThemeStore();
  const isDark = theme !== "light";

  const [isLoading, setIsLoading] = useState(true);

  // Live Projects State
  const [stats, setStats] = useState({
    totalProjects: 0,
    activeProjects: 0,
    planningProjects: 0,
    onHoldProjects: 0,
    milestoneOnTimeRate: null as number | null,
    avgProgress: 0,
    totalBudgetAllocated: 0,
    totalBudgetConsumed: 0,
    budgetUtilization: 0,
    overdueTasksCount: 0,
    criticalPathBlockers: 0,
    sprintVelocityPoints: 0,
  });

  const [projectPhaseDistribution, setProjectPhaseDistribution] = useState<any[]>([]);
  const [criticalProjectsList, setCriticalProjectsList] = useState<any[]>([]);
  const [criticalSprintTasks, setCriticalSprintTasks] = useState<any[]>([]);
  const [dailyDeliverables, setDailyDeliverables] = useState<any[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [kernelPrjEnabled, setKernelPrjEnabled] = useState(false);
  const [portfolioTotals, setPortfolioTotals] = useState<any>(null);

  const applyProjectsPayload = useCallback((json: any) => {
    setLoadError(json?.success ? null : "Couldn't load projects. Try refreshing.");
    if (json?.success && Array.isArray(json.data)) {
      const projects = json.data;
      const total = projects.length;
      const active = projects.filter((p: any) => p.status === "in_progress" || p.status === "active").length;
      const planning = projects.filter((p: any) => p.status === "planning").length;
      const onHold = projects.filter((p: any) => p.status === "on_hold").length;
      const completed = projects.filter((p: any) => p.status === "completed").length;
      // CH-11: on schedule = open projects with a due date not yet past (IST). There is no completion date,
      // so finished projects cannot be judged on time; with nothing to measure the rate is null ("--").
      const todayIst = businessDate(new Date());
      const openDated = projects.filter((p: any) => p.status !== "completed" && p.status !== "cancelled" && p.dueDate);
      const overdue = openDated.filter((p: any) => (businessDate(p.dueDate) ?? "") < (todayIst ?? "")).length;
      const onScheduleRate = openDated.length ? Math.round(((openDated.length - overdue) / openDated.length) * 1000) / 10 : null;
      const avgProg = total > 0 ? Math.round(projects.reduce((acc: number, p: any) => acc + (p.progress || 0), 0) / total) : 0;

      setStats({
        totalProjects: total,
        activeProjects: active,
        planningProjects: planning,
        onHoldProjects: onHold,
        milestoneOnTimeRate: onScheduleRate,
        avgProgress: avgProg,
        totalBudgetAllocated: 0,
        totalBudgetConsumed: 0,
        budgetUtilization: 0,
        overdueTasksCount: overdue,
        criticalPathBlockers: overdue,
        sprintVelocityPoints: completed,
      });

      if (total > 0) {
        setProjectPhaseDistribution([
          { name: "Active Execution", value: active },
          { name: "Planning & Scoping", value: planning },
          { name: "On Hold", value: onHold },
          { name: "Completed", value: completed },
        ].filter((p) => p.value > 0));

        setCriticalProjectsList(
          projects.slice(0, 5).map((p: any) => ({
            id: p._id?.slice(-8).toUpperCase() || "PRJ",
            name: p.name,
            lead: p.ownerId?.name || "Project Lead",
            progress: p.progress || 0,
            milestone: p.status || "Active",
            dueDate: p.dueDate ? new Date(p.dueDate).toLocaleDateString() : "Ongoing",
            status: p.status === "completed" ? "Completed" : p.status === "in_progress" ? "On Schedule" : "In Review",
            color: p.status === "completed" ? BRAND_COLORS.accent.green : BRAND_COLORS.accent.blue,
          }))
        );

        const countsByDate = new Map<string, number>();
        for (const proj of projects) {
          const d = proj.createdAt || proj.updatedAt;
          if (!d) continue;
          const dateStr = businessDate(d);
          if (!dateStr) continue;
          countsByDate.set(dateStr, (countsByDate.get(dateStr) || 0) + 1);
        }
        const sortedDeliverables = Array.from(countsByDate.entries())
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([date, count]) => ({ date, count }));
        setDailyDeliverables(sortedDeliverables);
      } else {
        setProjectPhaseDistribution([]);
        setCriticalProjectsList([]);
        setCriticalSprintTasks([]);
        setDailyDeliverables([]);
      }
    }
  }, []);

  const useClientLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

  useClientLayoutEffect(() => {
    const cached = peekCachedJson("/api/projects");
    if (cached) {
      applyProjectsPayload(cached);
      setIsLoading(false);
    }
  }, [applyProjectsPayload]);

  useEffect(() => {
    let isMounted = true;
    async function loadProjects() {
      const hasWarm = Boolean(peekCachedJson("/api/projects"));
      try {
        if (!hasWarm) {
          setIsLoading(true);
        }
        const res = await cachedFetch("/api/projects");
        const json = res.ok ? await res.json() : null;
        if (isMounted) applyProjectsPayload(json);
      } catch (err) {
        console.error("Failed to load projects dashboard:", err);
        if (isMounted) setLoadError("Couldn't load projects. Try refreshing.");
      } finally {
        if (isMounted) setIsLoading(false);
      }
    }
    loadProjects();
    fetch("/api/v2/projects/migration")
      .then((r) => (r.ok ? r.json() : null))
      .then((m) => {
        if (m?.report?.steps?.pjm_kernelEnabled) {
          setKernelPrjEnabled(true);
          return fetch("/api/v2/projects/portfolio").then((p) => (p.ok ? p.json() : null));
        }
        return null;
      })
      .then((p) => {
        if (p?.portfolio?.totals) setPortfolioTotals(p.portfolio.totals);
      })
      .catch(() => {});
    return () => { isMounted = false; };
  }, [applyProjectsPayload]);

  const formatCurrency = (val: number) => {
    return new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: "INR",
      maximumFractionDigits: 0,
    }).format(val);
  };

  return (
    <DashboardLayout
      sidebarSections={projectsSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Projects Portfolio Dashboard"
      pageName="Projects Dashboard"
      breadcrumbs={[{ label: "Projects", href: "/projects/dashboard" }, { label: "Portfolio Dashboard" }]}
      userName={session?.user?.name || "Program Manager"}
      userEmail={session?.user?.email || ""}
      userRole={session?.user?.role}
      onSignOut={() => signOut({ callbackUrl: "/auth/admin" })}
    >
      <div className="space-y-8 min-w-0 max-w-full font-mono">
        {/* Header Bar */}
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 border-b border-border/60 pb-6">
          <div className="min-w-0 max-w-2xl">
            <div className="flex items-center gap-2 mb-2">
              <span className="px-2.5 py-0.5 text-[10px] tracking-wider uppercase font-semibold bg-purple-500/10 text-purple-400 border border-purple-500/20">
                Portfolio Governance
              </span>
              {stats.milestoneOnTimeRate !== null && (
                <span className="px-2.5 py-0.5 text-[10px] tracking-wider uppercase font-semibold bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                  On schedule {stats.milestoneOnTimeRate}%
                </span>
              )}
            </div>
            <h1 className={PAGE_TITLE_CLASS}>
              Projects & Deliverables Dashboard
            </h1>
            <p className={PAGE_SUBTITLE_CLASS}>
              Cross-enterprise capital project delivery tracking milestone velocity, budget burn, sprint output, and risk blockers.
            </p>
          </div>

          <DashboardActionGroup count={2}>
            <Button
              asChild
              size="sm"
              className={cn(
                DASHBOARD_ACTION_BUTTON_CLASS,
                "bg-[#A77DFF] hover:bg-[#966be8] text-[#0A0A0A] font-bold shadow-sm"
              )}
            >
              <Link href="/projects">
                <Plus className="h-3.5 w-3.5 shrink-0" />
                New Project
              </Link>
            </Button>
            <Button
              asChild
              variant="outline"
              size="sm"
              className={cn(
                DASHBOARD_ACTION_BUTTON_CLASS,
                "border-border/70",
                isDark ? "bg-[#161616] text-[#F2F2F2] hover:bg-[#272727]" : "bg-white text-zinc-800 hover:bg-zinc-100"
              )}
            >
              <Link href="/projects">
                <FolderKanban className="h-3.5 w-3.5 shrink-0" />
                All Projects
              </Link>
            </Button>
          </DashboardActionGroup>
        </div>

        {/* 4 Primary Project KPI Cards */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 items-stretch">
          <div className="chart-animate-in chart-delay-1 h-full">
            <StatCard
              title="Active Capital Projects"
              value={`${stats.activeProjects} in execution`}
              subtitle={`${stats.totalProjects} total across enterprise`}
              icon={FolderKanban}
              iconTone="purple"
              bottomRight={
                <span className="border border-purple-500/25 bg-purple-500/10 text-purple-400 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap">
                  Portfolio
                </span>
              }
            />
          </div>
          <div className="chart-animate-in chart-delay-2 h-full">
            <StatCard
              title="Open Projects On Schedule"
              value={stats.milestoneOnTimeRate === null ? "--" : `${stats.milestoneOnTimeRate}%`}
              subtitle={`Avg progress across portfolio: ${stats.avgProgress}%`}
              icon={CheckCircle2}
              iconTone="success"
              bottomRight={
                <span className="border border-emerald-500/25 bg-emerald-500/10 text-emerald-500 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap">
                  Due dates
                </span>
              }
            />
          </div>
          <div className="chart-animate-in chart-delay-3 h-full">
            <StatCard
              title="Completed Projects"
              value={`${stats.sprintVelocityPoints} completed`}
              subtitle="Projects with status Completed"
              icon={Target}
              iconTone="info"
              bottomRight={
                <span className="border border-sky-500/25 bg-sky-500/10 text-sky-400 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap">
                  Velocity
                </span>
              }
            />
          </div>
          <div className="chart-animate-in chart-delay-4 h-full">
            <StatCard
              title="Overdue Projects"
              value={`${stats.criticalPathBlockers} overdue`}
              subtitle="Open projects past their due date (IST)"
              icon={ShieldAlert}
              iconTone={stats.criticalPathBlockers > 0 ? "destructive" : "muted"}
              bottomRight={
                <span
                  className={
                    stats.criticalPathBlockers > 0
                      ? "border border-red-500/25 bg-red-500/10 text-red-500 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap"
                      : "border border-emerald-500/25 bg-emerald-500/10 text-emerald-500 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap"
                  }
                >
                  {stats.criticalPathBlockers > 0 ? "Risk" : "Clear"}
                </span>
              }
            />
          </div>
        </div>

        {/* Flag-gated Projects Kernel v2 POC & Portfolio panel (PRJ-08) */}
        {kernelPrjEnabled && portfolioTotals && (
          <Card className="border-primary/20 bg-primary/5 rounded-none">
            <CardContent className="p-4 flex flex-wrap items-center justify-between gap-4">
              <div>
                <div className="text-sm font-medium text-foreground">Project Costing &amp; POC Accounting Active</div>
                <p className="text-xs text-muted-foreground">
                  Recognised: {formatCurrency((portfolioTotals.recognisedRevenueMinor || 0) / 100)} · Margin:{" "}
                  {formatCurrency((portfolioTotals.marginToDateMinor || 0) / 100)} · Over-budget / loss projects:{" "}
                  {portfolioTotals.losingCount || 0}
                </p>
              </div>
              <a
                href="/api/v2/projects/portfolio"
                target="_blank"
                rel="noreferrer"
                className="text-xs px-3 py-1.5 border border-border bg-background hover:bg-muted transition-colors"
              >
                Portfolio JSON
              </a>
            </CardContent>
          </Card>
        )}

        {/* Section 2: Visual Charts Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
          {/* Sprint Velocity & Daily Deliverables Throughput (Financial Section Standard Canonical Explorer Graph) */}
          <div className="lg:col-span-8 flex flex-col">
            <div className="border border-border/60 bg-card rounded-none flex-1 flex flex-col justify-between overflow-hidden">
              <div className="p-4 border-b border-border/60 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="w-2 h-2 rounded-full bg-[#A77DFF] animate-pulse" />
                    <h3 className="text-base font-bold text-foreground">
                      Sprint Velocity &amp; Daily Deliverables Throughput
                    </h3>
                  </div>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Day-by-day sprint burnup tracking completed engineering deliverables vs scope additions.
                  </p>
                </div>
              </div>
              <div className="p-3 flex-1 flex flex-col justify-center">
                <AnalyticsExplorerChart
                  defaultType="area"
                  data={dailyDeliverables.map((d: any) => ({
                    date: d.date,
                    value: d.count,
                  }))}
                  series={[{ key: "value", name: "Deliverables Completed", color: "#A77DFF" }]}
                  metricLabel="Deliverables Completed"
                  currencyPrefix=""
                  loading={isLoading && dailyDeliverables.length === 0}
                  error={loadError}
                />
              </div>
            </div>
          </div>

          {/* Projects by Lifecycle Phase Donut (CanonicalDonutChart) */}
          <div className="lg:col-span-4 flex flex-col">
            <Card className="rounded-none border-border bg-card shadow-none flex-1 flex flex-col justify-between">
              <CardHeader className="p-5 border-b border-border">
                <CardTitle className="font-sans text-lg tracking-[-0.05em] text-foreground">
                  Projects by Phase
                </CardTitle>
                <p className="mt-1 font-mono text-[12px] text-muted-foreground">
                  Portfolio balance between planning, execution, and signoff stages.
                </p>
              </CardHeader>
              <CardContent className="p-5 flex-1 flex flex-col justify-center">
                {projectPhaseDistribution.length > 0 ? (
                  <CanonicalDonutChart
                    data={projectPhaseDistribution}
                    totalLabel="Projects"
                    currencyPrefix=""
                    layout="stacked"
                  />
                ) : (
                  <div className="py-12 text-center text-xs text-muted-foreground font-mono">
                    No active projects across lifecycle phases
                  </div>
                )}
              </CardContent>
            </Card>
          </div>
        </div>

        {/* CH-10: on-time rate from project records; budget burn stays empty until projects carry budgets and posted costs (F18) */}
        <ProjectRateCharts />

        {/* Section 3: Critical Path Deliverables & Sprint Task Risks */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Critical Path Projects */}
          <div className="lg:col-span-8">
            <Card
              className={cn(
                "border border-border/60 shadow-sm h-full",
                isDark ? "bg-[#161616]" : "bg-card"
              )}
            >
              <CardHeader className="p-5 border-b border-border/60 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <CardTitle className="text-base font-bold">
                    Critical Strategic Deliverables
                  </CardTitle>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Key enterprise initiatives under active milestone tracking.
                  </p>
                </div>
                <Button
                  asChild
                  variant="outline"
                  size="sm"
                  className="text-xs font-mono h-8 border-border/60 self-start sm:self-auto"
                >
                  <Link href="/projects">All Projects</Link>
                </Button>
              </CardHeader>
              <CardContent className="p-0">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs font-mono min-w-[620px] whitespace-nowrap">
                    <thead className="border-b border-border/60 text-muted-foreground bg-muted/20 whitespace-nowrap">
                      <tr>
                        <th className="p-3 pl-5">Project / Lead</th>
                        <th className="p-3">Current Milestone</th>
                        <th className="p-3">Progress</th>
                        <th className="p-3 pr-5 text-right">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/40">
                      {criticalProjectsList.length === 0 ? (
                        <tr>
                          <td colSpan={4} className="py-12 text-center text-muted-foreground font-mono">
                            No active capital projects registered for this organization.
                          </td>
                        </tr>
                      ) : (
                        criticalProjectsList.map((prj, i) => (
                          <tr key={i} className="hover:bg-muted/10 transition-colors">
                            <td className="p-3 pl-5">
                              <div className="font-bold text-foreground">{prj.name}</div>
                              <div className="text-[10px] text-muted-foreground">{prj.id} • Lead: {prj.lead}</div>
                            </td>
                            <td className="p-3 text-muted-foreground">
                              <div>{prj.milestone}</div>
                              <div className="text-[10px] text-muted-foreground/80">Target: {prj.dueDate}</div>
                            </td>
                            <td className="p-3">
                              <div className="flex items-center gap-2">
                                <div className="w-16 h-1.5 bg-border/40 overflow-hidden">
                                  <div
                                    className="h-full bg-[#A77DFF]"
                                    style={{ width: `${prj.progress}%` }}
                                  />
                                </div>
                                <span className="text-[10px] text-muted-foreground">{prj.progress}%</span>
                              </div>
                            </td>
                            <td className="p-3 pr-5 text-right">
                              <span
                                className="px-2 py-0.5 rounded text-[10px] font-bold"
                                style={{
                                  backgroundColor: `${prj.color}20`,
                                  color: prj.color,
                                  border: `1px solid ${prj.color}40`,
                                }}
                              >
                                {prj.status}
                              </span>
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

          {/* Overdue Tasks / Blockers */}
          <div className="lg:col-span-4">
            <Card
              className={cn(
                "border border-border/60 shadow-sm h-full",
                isDark ? "bg-[#161616]" : "bg-card"
              )}
            >
              <CardHeader className="p-5 border-b border-border/60">
                <CardTitle className="text-base font-bold text-red-500 flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4" /> Blockers & Overdue Tasks
                </CardTitle>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Critical sprint deliverables delaying scheduled releases.
                </p>
              </CardHeader>
              <CardContent className="p-0">
                <div className="divide-y divide-border/40">
                  {criticalSprintTasks.length === 0 ? (
                    <div className="p-8 text-center text-xs text-muted-foreground font-mono">
                      Zero critical sprint blockers detected.
                    </div>
                  ) : (
                    criticalSprintTasks.map((t, idx) => (
                      <div key={idx} className="p-4 hover:bg-muted/10 transition-colors">
                        <div className="flex justify-between items-start mb-1">
                          <span className="text-xs font-bold text-foreground max-w-[200px]">
                            {t.task}
                          </span>
                          <span className="px-1.5 py-0.2 rounded text-[9px] font-bold bg-red-500/10 text-red-400 border border-red-500/20">
                            {t.priority}
                          </span>
                        </div>
                        <div className="text-[10px] text-muted-foreground flex justify-between items-center mt-1">
                          <span>Project: {t.project}</span>
                          <span className="text-red-400 font-bold">{t.daysOverdue} days overdue</span>
                        </div>
                        <div className="text-[10px] text-muted-foreground mt-0.5">
                          Assignee: {t.assignee}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </CardContent>
            </Card>
          </div>
        </div>
      </div>
    </DashboardLayout>
  );
}
