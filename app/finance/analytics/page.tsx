"use client";

import { useEffect, useState, useCallback } from "react";
import dynamic from "next/dynamic";
import { cachedFetch } from "@/lib/api/cachedFetch";
import { useSession, signOut } from "next-auth/react";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  BarChart3,
  PieChart as PieChartIcon,
  RefreshCw,
  ArrowLeft,
} from "lucide-react";
import { CanvasPieChart } from "@/components/inventory/CanvasCharts";
import { useThemeStore } from "@/store/themeStore";
import { BRAND_ACCENT_PALETTE } from "@/lib/constants/brandColors";
import { cn } from "@/lib/utils";
import Link from "next/link";
import {
  BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid,
} from "recharts";

const AnalyticsExplorerChart = dynamic(
  () => import("@/components/charts/AnalyticsExplorerChart").then((m) => m.AnalyticsExplorerChart),
  { ssr: false, loading: () => <Skeleton className="h-[640px] w-full rounded-none" /> },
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
        <div className="flex flex-col gap-4 border-b border-border pb-6 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="font-mono text-[11px] uppercase text-muted-foreground">Finance · Analytics & Visualizations</p>
            <h1 className="mt-1 font-sans text-3xl tracking-[-0.05em] text-foreground">Financial Analytics</h1>
            <p className="mt-1 font-mono text-sm text-muted-foreground">
              Consolidated run-rate, cash velocity, and capital allocation.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              asChild
              variant="outline"
              size="sm"
            >
              <Link href="/finance/summary">
                <ArrowLeft className="mr-1.5 h-4 w-4" />
                Back to Dashboard
              </Link>
            </Button>
            <Button
              onClick={fetchAnalytics}
              variant="outline"
              size="sm"
            >
              <RefreshCw className={cn("mr-1.5 h-4 w-4", isLoading && "animate-spin")} />
              Refresh
            </Button>
          </div>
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
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Monthly Velocity Bar Chart */}
          <div className="lg:col-span-7 xl:col-span-8">
            <Card className="rounded-none border-border bg-card h-full flex flex-col">
              <CardHeader className="pb-3 border-b border-border">
                <div className="flex items-center justify-between">
                  <div>
                    <div className="flex items-center gap-2">
                      <BarChart3 className="h-4 w-4 text-(--positive)" />
                      <CardTitle className="font-sans text-lg tracking-[-0.05em] text-foreground">
                        Monthly Revenue & Ledger Throughput
                      </CardTitle>
                    </div>
                    <p className="mt-1 font-mono text-[12px] text-muted-foreground">
                      Periodic billing intake and cash realization.
                    </p>
                  </div>
                  <span className="font-mono text-[11px] text-muted-foreground uppercase">
                    Monthly Vol
                  </span>
                </div>
              </CardHeader>
              <CardContent className="p-4 flex-1">
                {!isLoading && !loadError && !data?.monthlyPerformance?.length ? (
                  <div className="text-center py-24 text-xs font-mono text-muted-foreground">
                    No posted revenue or expenses to chart yet
                  </div>
                ) : (
                  <div className="h-[320px] w-full pt-4">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart
                        data={data?.monthlyPerformance ?? []}
                        margin={{ top: 8, right: 16, bottom: 0, left: 0 }}
                      >
                        <CartesianGrid stroke="var(--border)" strokeDasharray="2 4" vertical={false} />
                        <XAxis
                          dataKey="date"
                          tickLine={false}
                          axisLine={false}
                          tick={{ fill: "var(--muted-foreground)", fontSize: 11, fontFamily: "var(--font-roboto-mono)" }}
                        />
                        <YAxis
                          orientation="right"
                          width={56}
                          tickLine={false}
                          axisLine={false}
                          tick={{ fill: "var(--muted-foreground)", fontSize: 11, fontFamily: "var(--font-roboto-mono)" }}
                          tickFormatter={(v: number) => `₹${(v / 1000).toFixed(0)}k`}
                        />
                        <Tooltip
                          isAnimationActive={false}
                          content={({ active, payload }) => {
                            if (!active || !payload?.length) return null;
                            const row = payload[0].payload;
                            return (
                              <div className="border border-border bg-card px-4 py-3 font-mono text-[13px] text-card-foreground">
                                <p className="mb-2 text-muted-foreground">{row.date}</p>
                                <div className="space-y-1">
                                  <div className="flex justify-between gap-6">
                                    <span className="flex items-center gap-2 text-muted-foreground">
                                      <span className="h-2.5 w-2.5 bg-(--positive)" />Revenue:
                                    </span>
                                    <span className="tabular-nums">{formatCurrency(row.revenue ?? row.value ?? 0)}</span>
                                  </div>
                                  {row.expenses !== undefined && (
                                    <div className="flex justify-between gap-6">
                                      <span className="flex items-center gap-2 text-muted-foreground">
                                        <span className="h-2.5 w-2.5 bg-(--negative-text)" />Expenses:
                                      </span>
                                      <span className="tabular-nums">{formatCurrency(row.expenses)}</span>
                                    </div>
                                  )}
                                </div>
                              </div>
                            );
                          }}
                        />
                        <Bar
                          dataKey="value"
                          fill="var(--positive)"
                          radius={[0, 0, 0, 0]}
                          maxBarSize={48}
                          isAnimationActive={false}
                        />
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                )}
              </CardContent>
            </Card>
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
              <CardContent className="p-4 flex-1 flex flex-col justify-center items-center min-h-[320px]">
                {data?.expenseBreakdown && data.expenseBreakdown.length > 0 ? (
                  <CanvasPieChart
                    data={data.expenseBreakdown}
                    nameKey="name"
                    valueKey="value"
                    colors={BRAND_ACCENT_PALETTE}
                    isDark={isDark}
                    pageSize={5}
                    title="TOTAL OPEX"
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
