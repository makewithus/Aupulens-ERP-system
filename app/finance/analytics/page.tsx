"use client";

import { useEffect, useState, useCallback, useMemo } from "react";
import dynamic from "next/dynamic";
import { cachedFetch } from "@/lib/api/cachedFetch";
import { useSession, signOut } from "next-auth/react";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { DashboardActionGroup, DASHBOARD_ACTION_BUTTON_CLASS, PAGE_EYEBROW_CLASS, PAGE_SUBTITLE_CLASS, PAGE_TITLE_CLASS } from "@/components/dashboard/DashboardActionGroup";
import { Skeleton } from "@/components/ui/skeleton";
import {
  PieChart as PieChartIcon,
  RefreshCw,
  ArrowLeft,
} from "lucide-react";
import { useThemeStore } from "@/store/themeStore";
import { BRAND_COLORS, BRAND_ACCENT_PALETTE } from "@/lib/constants/brandColors";
import { cn } from "@/lib/utils";
import Link from "next/link";

const AnalyticsExplorerChart = dynamic(
  () => import("@/components/charts/AnalyticsExplorerChart").then((m) => m.AnalyticsExplorerChart),
  { ssr: false, loading: () => <Skeleton className="h-[640px] w-full rounded-none" /> },
);

const CanonicalCategoricalChart = dynamic(
  () => import("@/components/charts/CanonicalCategoricalChart").then((m) => m.CanonicalCategoricalChart),
  { ssr: false, loading: () => <Skeleton className="h-[420px] w-full rounded-none" /> },
);

const CanonicalDonutChart = dynamic(
  () => import("@/components/charts/CanonicalDonutChart").then((m) => m.CanonicalDonutChart),
  { ssr: false, loading: () => <Skeleton className="h-[260px] w-full rounded-none" /> },
);

export default function FinanceAnalyticsPage() {
  const { data: session } = useSession();
  const { theme } = useThemeStore();
  const isDark = theme !== "light";

  const [isLoading, setIsLoading] = useState(true);
  const [data, setData] = useState<any>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const fetchAnalytics = useCallback(async () => {
    try {
      setIsLoading(true);
      setLoadError(null);
      const res = await cachedFetch("/api/finance/summary");
      if (res.ok) {
        const json = await res.json();
        setData(json.summary);
      } else {
        setLoadError("Couldn't load finance analytics. Try refreshing.");
      }
    } catch (err) {
      console.error("Error fetching finance analytics:", err);
      setLoadError("Couldn't load finance analytics. Try refreshing.");
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchAnalytics();
  }, [fetchAnalytics]);

  const formatCurrency = (val: number) =>
    new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: "INR",
      maximumFractionDigits: 0,
    }).format(val || 0);

  const monthlyPerformanceData = useMemo(() => {
    if (!data?.monthlyPerformance || !Array.isArray(data.monthlyPerformance)) return [];
    return data.monthlyPerformance.map((row: any) => ({
      ...row,
      revenue: Number(row.revenue ?? row.value ?? 0),
      expenses: Number(row.expenses ?? 0),
    }));
  }, [data?.monthlyPerformance]);

  return (
    <DashboardLayout
      sidebarSections={financeSidebarConfig}
      dashboardTitle="Finance"
      pageName="Financial Analytics"
      breadcrumbs={[
        { label: "Finance", href: "/finance/summary" },
        { label: "Analytics & Visualizations" },
      ]}
      userName={session?.user?.name || "Finance Admin"}
      userEmail={session?.user?.email || ""}
      userRole={session?.user?.role}
      onSignOut={() => signOut({ callbackUrl: "/auth/finance" })}
      onRefresh={fetchAnalytics}
      profilePath="/finance/profile"
    >
      <div className="space-y-8 font-mono min-w-0 max-w-full">
        {/* Header Toolbar (matching UI Kit page header pattern) */}
        <div className="flex flex-col gap-4 border-b border-border pb-6 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0 max-w-2xl">
            <p className={PAGE_EYEBROW_CLASS}>Finance · Analytics &amp; Visualizations</p>
            <h1 className={PAGE_TITLE_CLASS}>Financial Analytics</h1>
            <p className={PAGE_SUBTITLE_CLASS}>
              Consolidated run-rate, cash velocity, and capital allocation.
            </p>
          </div>

          <DashboardActionGroup count={2}>
            <Button
              asChild
              variant="outline"
              size="sm"
              className={DASHBOARD_ACTION_BUTTON_CLASS}
            >
              <Link href="/finance/summary">
                <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
                Back to Dashboard
              </Link>
            </Button>
            <Button
              onClick={fetchAnalytics}
              variant="outline"
              size="sm"
              className={DASHBOARD_ACTION_BUTTON_CLASS}
            >
              <RefreshCw className={cn("h-3.5 w-3.5 shrink-0", isLoading && "animate-spin")} />
              Refresh
            </Button>
          </DashboardActionGroup>
        </div>

        {/* 1. 2-Year Consolidated Financial Velocity & Cash Runway (Stock explorer chart) */}
        <div className="space-y-3">
          <div className="border-b border-border pb-3">
            <h2 className="font-sans text-2xl tracking-[-0.05em] text-foreground">
              Consolidated Run-Rate & Cash Velocity
            </h2>
            <p className="mt-1 font-mono text-[13px] text-muted-foreground">
              Interactive historical explorer. Scroll to zoom, drag to pan, use the navigator strip to jump through history.
            </p>
          </div>

          <AnalyticsExplorerChart
            defaultType="area"
            data={data?.revenueTimeline}
            metricLabel="Financial Inflow"
            flowTimeframes
            loading={isLoading && !data}
            error={loadError}
          />
        </div>

        {/* 2. Monthly Revenue Velocity & Operating Expense Allocation */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Monthly Velocity Canonical Chart */}
          <div className="lg:col-span-7 xl:col-span-8">
            <CanonicalCategoricalChart
              title="Monthly Revenue & Ledger Throughput"
              subtitle="Periodic billing intake and cash realization."
              data={monthlyPerformanceData}
              xAxisKey="date"
              series={[
                { key: "revenue", name: "Revenue", color: BRAND_COLORS.accent.green },
                { key: "expenses", name: "Expenses", color: BRAND_COLORS.accent.red },
              ]}
              defaultType="bar"
              stackBars={true}
              metricLabel="Revenue & Expenses"
              currencyPrefix="₹"
              emptyMessage="No posted revenue or expenses to chart yet"
              loading={isLoading && !data}
              error={loadError}
            />
          </div>

          {/* Operating Expense Breakdown (Donut Chart) */}
          <div className="lg:col-span-5 xl:col-span-4">
            <Card className="rounded-none border-border bg-card flex flex-col h-full">
              <CardHeader className="pb-3 border-b border-border">
                <div className="flex items-center justify-between">
                  <div>
                    <div className="flex items-center gap-2">
                      <PieChartIcon className="h-4 w-4 text-(--accent-purple)" />
                      <CardTitle className="font-sans text-lg tracking-[-0.05em] text-foreground">
                        Operating Expense Allocation
                      </CardTitle>
                    </div>
                    <p className="mt-1 font-mono text-[12px] text-muted-foreground">
                      Capital allocation across posted accounts.
                    </p>
                  </div>
                  <span className="font-mono text-[11px] text-muted-foreground uppercase">
                    OpEx Share
                  </span>
                </div>
              </CardHeader>
              <CardContent className="p-4 flex-1 flex flex-col justify-center">
                {data?.expenseBreakdown && data.expenseBreakdown.length > 0 ? (
                  <CanonicalDonutChart
                    data={data.expenseBreakdown}
                    totalLabel="Total OpEx"
                    currencyPrefix="₹"
                    maxSlices={5}
                    layout="stacked"
                  />
                ) : (
                  <div className="text-center py-12 text-xs font-mono text-muted-foreground">
                    No posted expense accounts found for current period
                  </div>
                )}
              </CardContent>
            </Card>
          </div>
        </div>
      </div>
    </DashboardLayout>
  );
}
