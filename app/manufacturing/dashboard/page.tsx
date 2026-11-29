"use client";

import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { useSession, signOut } from "next-auth/react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { manufacturingSidebarConfig } from "@/config/sidebar/manufacturing";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  DashboardActionGroup,
  DASHBOARD_ACTION_BUTTON_CLASS,
  PAGE_EYEBROW_CLASS,
  PAGE_SUBTITLE_CLASS,
  PAGE_TITLE_CLASS,
} from "@/components/dashboard/DashboardActionGroup";
import {
  Factory,
  Package,
  FileText,
  AlertCircle,
  CheckCircle,
  Clock,
  Plus,
  ArrowRight,
  TrendingUp,
  BarChart3,
  Truck,
  RotateCcw,
} from "lucide-react";
import { StatsRowSkeleton, FullPageLoadingSkeleton } from "@/components/ui/loading-skeletons";
import { StatCard } from "@/components/admin/StatCard";
import { cachedFetch, peekCachedJson } from "@/lib/api/cachedFetch";
import {
  PRODUCTION_STATUS_LABELS,
  PRODUCTION_STATUS_COLORS,
  type ProductionStatus,
} from "@/lib/constants/statuses";
import { cn } from "@/lib/utils";


interface ManufacturingSummary {
  demandForecast: number;
  inProduction: number;
  qcPending: number;
  rework: number;
  finished: number;
  totalBoms: number;
  totalProducts: number;
  totalOrders: number;
  totalShipments: number;
  oee: number;
  recentOrders: any[];
}

export default function ManufacturingDashboard() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const [isLoading, setIsLoading] = useState(true);
  const [summary, setSummary] = useState<ManufacturingSummary>({
    demandForecast: 0,
    inProduction: 0,
    qcPending: 0,
    rework: 0,
    finished: 0,
    totalBoms: 0,
    totalProducts: 0,
    totalOrders: 0,
    totalShipments: 0,
    oee: 0,
    recentOrders: [],
  });

  const applySummaryPayload = useCallback((data: any) => {
    const stats = data?.stats || {};
    const sum = data?.summary || {};
    const recent = data?.recentOrders || [];

    setSummary({
      demandForecast: sum.demandForecast ?? stats.demandForecast ?? 0,
      inProduction: sum.inProduction ?? stats.inProduction ?? 0,
      qcPending: sum.qcPending ?? stats.qcPending ?? 0,
      rework: sum.rework ?? stats.rework ?? 0,
      finished: sum.finished ?? stats.finished ?? 0,
      totalBoms: sum.totalBoms ?? stats.totalBoms ?? 0,
      totalProducts: sum.totalProducts ?? stats.totalProducts ?? 0,
      totalOrders: stats.totalOrders ?? 0,
      totalShipments: stats.totalShipments ?? 0,
      oee: stats.oee ?? 0,
      recentOrders: recent,
    });
  }, []);

  const useClientLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

  useClientLayoutEffect(() => {
    const cached = peekCachedJson("/api/manufacturing/summary");
    if (cached) {
      applySummaryPayload(cached);
      setIsLoading(false);
    }
  }, [applySummaryPayload]);

  const fetchSummary = useCallback(async () => {
    const hasWarm = Boolean(peekCachedJson("/api/manufacturing/summary"));
    try {
      if (!hasWarm) {
        setIsLoading(true);
      }
      const res = await cachedFetch("/api/manufacturing/summary");
      if (!res.ok) throw new Error("Failed to load manufacturing summary");
      const data = await res.json();
      applySummaryPayload(data);
    } catch (err) {
      console.error("Error fetching manufacturing summary:", err);
    } finally {
      setIsLoading(false);
    }
  }, [applySummaryPayload]);

  useEffect(() => {
    fetchSummary();
  }, [fetchSummary]);

  return (
    <DashboardLayout
      sidebarSections={manufacturingSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Manufacturing Operational Dashboard"
      pageName="Manufacturing Dashboard"
      breadcrumbs={[
        { label: "Manufacturing", href: "/manufacturing/dashboard" },
        { label: "Operational Dashboard" },
      ]}
      userName={session?.user?.name || ""}
      userEmail={session?.user?.email || ""}
      userRole={session?.user?.role}
      onSignOut={() => signOut({ callbackUrl: "/auth/manufacturing" })}
      onRefresh={fetchSummary}
      profilePath="/manufacturing/profile"
    >
      <div className="space-y-6 min-w-0 max-w-full">
        {/* Page Header */}
        <div className="flex flex-col gap-5 pb-6 border-b border-border xl:flex-row xl:items-center xl:justify-between">
          <div className="min-w-0 flex-1 max-w-xl space-y-1">
            <span className={PAGE_EYEBROW_CLASS}>
              Shop Floor & Production
            </span>
            <h1 className={PAGE_TITLE_CLASS}>
              Manufacturing Operations
            </h1>
            <p className={PAGE_SUBTITLE_CLASS}>
              Real-time shop floor execution, production order throughput, line utilization, and quality assurance.
            </p>
          </div>
          <DashboardActionGroup count={3}>
            <Button asChild size="sm" className={DASHBOARD_ACTION_BUTTON_CLASS}>
              <Link href="/manufacturing/manufacturing">
                <Plus className="h-3.5 w-3.5 shrink-0" />
                New Production Order
              </Link>
            </Button>
            <Button asChild variant="outline" size="sm" className={DASHBOARD_ACTION_BUTTON_CLASS}>
              <Link href="/manufacturing/bom">
                <FileText className="h-3.5 w-3.5 shrink-0" />
                Configure BoM
              </Link>
            </Button>
            <Button asChild variant="outline" size="sm" className={DASHBOARD_ACTION_BUTTON_CLASS}>
              <Link href="/manufacturing/reports">
                <BarChart3 className="h-3.5 w-3.5 shrink-0" />
                Production Reports
              </Link>
            </Button>
          </DashboardActionGroup>
        </div>

        {/* Top Operational Status KPIs (balanced 3×3 grid consistent with canonical StatCard) */}
        {isLoading ? (
          <StatsRowSkeleton count={6} />
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 auto-rows-fr items-stretch">
            <div className="chart-animate-in chart-delay-1 h-full">
              <StatCard
                title="Planning & Demand"
                value={summary.demandForecast}
                subtitle="Orders to Plan"
                icon={Clock}
                iconTone="info"
                bottomRight={
                  <span className="border border-sky-500/25 bg-sky-500/10 text-sky-400 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap">
                    Queued
                  </span>
                }
              />
            </div>
            <div className="chart-animate-in chart-delay-2 h-full">
              <StatCard
                title="In Production"
                value={summary.inProduction}
                subtitle="Reserved / Issued / In Work"
                icon={Factory}
                iconTone="warning"
                bottomRight={
                  <span className="border border-amber-500/25 bg-amber-500/10 text-amber-500 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap">
                    Active
                  </span>
                }
              />
            </div>
            <div className="chart-animate-in chart-delay-3 h-full">
              <StatCard
                title="QC Pending"
                value={summary.qcPending}
                subtitle="Awaiting Quality Check"
                icon={CheckCircle}
                iconTone="purple"
                bottomRight={
                  <span className="border border-purple-500/25 bg-purple-500/10 text-purple-400 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap">
                    Inspection
                  </span>
                }
              />
            </div>
            <div className="chart-animate-in chart-delay-4 h-full">
              <StatCard
                title="Rework"
                value={summary.rework}
                subtitle="QC Failed / Rework Queue"
                icon={RotateCcw}
                iconTone="destructive"
                bottomRight={
                  <span className="border border-red-500/25 bg-red-500/10 text-red-500 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap">
                    Hold
                  </span>
                }
              />
            </div>
            <div className="chart-animate-in chart-delay-5 h-full">
              <StatCard
                title="Finished Goods"
                value={summary.finished}
                subtitle="Completed Orders"
                icon={TrendingUp}
                iconTone="success"
                bottomRight={
                  <span className="border border-emerald-500/25 bg-emerald-500/10 text-emerald-500 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap">
                    Ready
                  </span>
                }
              />
            </div>
            <div className="chart-animate-in chart-delay-6 h-full">
              <StatCard
                title="Bill of Materials"
                value={summary.totalBoms}
                subtitle="Active BOM Recipes"
                icon={FileText}
                iconTone="info"
                bottomRight={
                  <span className="border border-sky-500/25 bg-sky-500/10 text-sky-400 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap">
                    Recipes
                  </span>
                }
              />
            </div>
            <div className="chart-animate-in chart-delay-4 h-full">
              <StatCard
                title="Products Catalog"
                value={summary.totalProducts}
                subtitle="Finished & Sub-assemblies"
                icon={Package}
                iconTone="purple"
                bottomRight={
                  <span className="border border-purple-500/25 bg-purple-500/10 text-purple-400 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap">
                    SKUs
                  </span>
                }
              />
            </div>
            <div className="chart-animate-in chart-delay-5 h-full">
              <StatCard
                title="Active Shipments"
                value={summary.totalShipments}
                subtitle="Freight & Dispatch Orders"
                icon={Truck}
                iconTone="warning"
                bottomRight={
                  <span className="border border-amber-500/25 bg-amber-500/10 text-amber-500 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap">
                    Dispatch
                  </span>
                }
              />
            </div>
            <div className="chart-animate-in chart-delay-6 h-full">
              <StatCard
                title="OEE Benchmark"
                value={summary.oee > 0 ? `${summary.oee}%` : "0%"}
                subtitle="Shop Floor Telemetry"
                icon={BarChart3}
                iconTone="success"
                bottomRight={
                  <span className="border border-emerald-500/25 bg-emerald-500/10 text-emerald-500 inline-flex items-center px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap">
                    Efficiency
                  </span>
                }
              />
            </div>
          </div>
        )}

        {/* Operational Flow Cards */}
        <div className="grid gap-6 grid-cols-1 md:grid-cols-3">
          {/* Quick Actions Card */}
          <Card className="md:col-span-1 border border-border/40 shadow-none rounded-none bg-background">
            <CardHeader className="p-6 border-b border-border/20">
              <CardTitle className="text-base font-bold">Quick Actions</CardTitle>
            </CardHeader>
            <CardContent className="p-6 space-y-2">
              <Link
                href="/manufacturing/manufacturing"
                className="block p-3 border border-border/30 rounded-none hover:bg-muted/40 transition-colors group"
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <div className="h-8 w-8 rounded-none bg-blue-500/10 border border-blue-500/20 flex items-center justify-center">
                      <Plus className="h-4 w-4 text-blue-500" />
                    </div>
                    <div>
                      <div className="font-semibold text-sm">New Production Order</div>
                      <div className="text-xs text-muted-foreground">
                        Schedule factory execution
                      </div>
                    </div>
                  </div>
                  <ArrowRight className="h-4 w-4 text-muted-foreground group-hover:translate-x-1 transition-transform" />
                </div>
              </Link>

              <Link
                href="/manufacturing/bom"
                className="block p-3 border border-border/30 rounded-none hover:bg-muted/40 transition-colors group"
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <div className="h-8 w-8 rounded-none bg-purple-500/10 border border-purple-500/20 flex items-center justify-center">
                      <FileText className="h-4 w-4 text-purple-500" />
                    </div>
                    <div>
                      <div className="font-semibold text-sm">New Bill of Materials</div>
                      <div className="text-xs text-muted-foreground">
                        Configure multi-level component BoM
                      </div>
                    </div>
                  </div>
                  <ArrowRight className="h-4 w-4 text-muted-foreground group-hover:translate-x-1 transition-transform" />
                </div>
              </Link>

              <Link
                href="/manufacturing/products"
                className="block p-3 border border-border/30 rounded-none hover:bg-muted/40 transition-colors group"
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <div className="h-8 w-8 rounded-none bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center">
                      <Package className="h-4 w-4 text-emerald-500" />
                    </div>
                    <div>
                      <div className="font-semibold text-sm">Products & Components</div>
                      <div className="text-xs text-muted-foreground">
                        Catalog items & raw materials
                      </div>
                    </div>
                  </div>
                  <ArrowRight className="h-4 w-4 text-muted-foreground group-hover:translate-x-1 transition-transform" />
                </div>
              </Link>

              <Link
                href="/manufacturing/reports"
                className="block p-3 border border-border/30 rounded-none hover:bg-muted/40 transition-colors group"
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <div className="h-8 w-8 rounded-none bg-amber-500/10 border border-amber-500/20 flex items-center justify-center">
                      <BarChart3 className="h-4 w-4 text-amber-500" />
                    </div>
                    <div>
                      <div className="font-semibold text-sm">Analytics & Reports</div>
                      <div className="text-xs text-muted-foreground">
                        Production output & quality audit
                      </div>
                    </div>
                  </div>
                  <ArrowRight className="h-4 w-4 text-muted-foreground group-hover:translate-x-1 transition-transform" />
                </div>
              </Link>
            </CardContent>
          </Card>

          {/* Recent Orders Card */}
          <Card className="md:col-span-2 border border-border/40 shadow-none rounded-none bg-background">
            <CardHeader className="flex flex-row items-center justify-between p-6 border-b border-border/20">
              <div>
                <CardTitle className="text-base font-bold">Recent Manufacturing Orders</CardTitle>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Latest work orders queued or running across assembly lines.
                </p>
              </div>
              <Button variant="ghost" size="sm" asChild className="text-xs font-mono">
                <Link href="/manufacturing/manufacturing">View All Orders</Link>
              </Button>
            </CardHeader>
            <CardContent className="p-6">
              {summary.recentOrders.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-12 text-center text-muted-foreground">
                  <Factory className="h-10 w-10 mb-2 opacity-20" />
                  <p className="text-sm">No manufacturing orders recorded yet</p>
                  <Button asChild size="sm" className="mt-4 text-xs font-mono">
                    <Link href="/manufacturing/manufacturing">
                      <Plus className="w-3.5 h-3.5 mr-1" /> Create First Order
                    </Link>
                  </Button>
                </div>
              ) : (
                <div className="space-y-3">
                  {summary.recentOrders.map((order) => {
                    const ps = (order.productionStatus || order.status || "demand_forecast") as ProductionStatus;
                    const colors = PRODUCTION_STATUS_COLORS[ps] || {
                      bg: "bg-muted/20 border-border/30",
                      text: "text-muted-foreground",
                    };
                    const label = PRODUCTION_STATUS_LABELS[ps] || order.productionStatus || order.status || ps;
                    return (
                      <div
                        key={order._id || order.id}
                        className="flex items-center justify-between p-3 border border-border/30 hover:bg-muted/20 transition-colors rounded-none"
                      >
                        <div className="flex items-center gap-3">
                          <div className="h-9 w-9 bg-muted/40 rounded-none flex items-center justify-center border border-border/30">
                            <Factory className="h-4 w-4 text-muted-foreground" />
                          </div>
                          <div>
                            <p className="text-sm font-semibold text-foreground">
                              {order.id || order.name}
                            </p>
                            <p className="text-xs text-muted-foreground">
                              {order.product} · Qty: {order.quantity}
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-4">
                          <span
                            className={cn(
                              "inline-flex items-center px-2 py-0.5 text-[11px] font-mono font-medium border rounded-none uppercase",
                              colors.bg,
                              colors.text
                            )}
                          >
                            {label}
                          </span>
                          <div className="text-xs text-muted-foreground font-mono w-20 text-right">
                            {order.date}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    </DashboardLayout>
  );
}
