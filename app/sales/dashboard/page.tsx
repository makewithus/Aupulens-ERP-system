"use client";

import { useEffect, useState, useMemo } from "react";
import { useSession, signOut } from "next-auth/react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { salesSidebarConfig } from "@/config/sidebar/sales";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableHeader,
  TableBody,
  TableHead,
  TableRow,
  TableCell,
} from "@/components/ui/table";
import {
  DollarSign,
  ShoppingCart,
  Plus,
  BarChart3,
  GitBranch,
  ArrowRight,
  TrendingUp,
  Percent,
} from "lucide-react";
import { StatCard as FinanceStatCard } from "@/components/finance/StatCard";
import { StatsRowSkeleton } from "@/components/ui/loading-skeletons";
import { BRAND_COLORS } from "@/lib/constants/brandColors";
import { cn } from "@/lib/utils";
import { cachedFetch } from "@/lib/api/cachedFetch";

const STAGE_TONE: Record<string, string> = {
  Paid: "border-(--positive)/40 text-(--positive)",
  Accepted: "border-(--accent-purple)/40 text-(--accent-purple)",
  Invoiced: "border-(--accent-blue)/40 text-(--accent-blue)",
  Draft: "border-border text-muted-foreground",
};

export default function SalesDashboardPage() {
  const { data: session, status } = useSession();
  const router = useRouter();

  const [isLoading, setIsLoading] = useState(true);

  // Sales-specific parameters & KPIs (Dynamic with database isolation)
  const [salesKPIs, setSalesKPIs] = useState({
    netRevenue: 0,
    revenueGrowthMoM: 0,
    openPipelineValue: 0,
    openQuotesCount: 0,
    averageOrderValue: 0,
    aovChange: 0,
    q2cConversionRate: 0,
    activeSubscriptionsARR: 0,
    activeTenants: 1,
  });

  const [recentOrders, setRecentOrders] = useState<any[]>([]);
  const [q2cPipelineStages, setQ2cPipelineStages] = useState<any[]>([]);

  useEffect(() => {
    let isMounted = true;
    async function loadSalesDashboard() {
      try {
        setIsLoading(true);
        const fetchJson = async (url: string) => {
          try {
            const r = await cachedFetch(url);
            return r.ok ? await r.json() : null;
          } catch {
            return null;
          }
        };

        const [summaryRes, analyticsRes, ordersRes] = await Promise.all([
          fetchJson("/api/sales/summary"),
          fetchJson("/api/sales/analytics"),
          fetchJson("/api/sales/orders?limit=5"),
        ]);

        if (isMounted) {
          const rev = summaryRes?.totalRevenue || 0;
          const ordersCount = summaryRes?.totalOrders || 0;
          const quotesCount = summaryRes?.totalQuotations || 0;
          const aov = ordersCount > 0 ? Math.round(rev / ordersCount) : 0;
          const convRate = quotesCount > 0 ? Math.min(100, Math.round((ordersCount / quotesCount) * 100)) : (ordersCount > 0 ? 100 : 0);

          setSalesKPIs({
            netRevenue: rev,
            revenueGrowthMoM: summaryRes?.trends?.revenue || 0,
            openPipelineValue: 0,
            openQuotesCount: quotesCount,
            averageOrderValue: aov,
            aovChange: summaryRes?.trends?.orders || 0,
            q2cConversionRate: convRate,
            activeSubscriptionsARR: 0,
            activeTenants: 1,
          });

          // Pipeline stages
          setQ2cPipelineStages([
            { name: "Draft Quotations", count: quotesCount, value: `₹${(quotesCount * aov).toLocaleString("en-IN")}`, percent: quotesCount > 0 ? 100 : 0, color: "var(--accent-blue)" },
            { name: "Confirmed Orders", count: ordersCount, value: `₹${rev.toLocaleString("en-IN")}`, percent: convRate, color: "var(--positive)" },
          ]);

          // Recent orders
          if (ordersRes?.items && Array.isArray(ordersRes.items)) {
            setRecentOrders(ordersRes.items.map((ord: any) => ({
              id: ord.name || ord.code || (ord._id ? `SO-${ord._id.slice(-6).toUpperCase()}` : "SO-NEW"),
              customer: ord.partnerId?.name || ord.customerName || "Customer",
              amount: ord.totals?.amountTotal || ord.totalAmount || 0,
              stage: ord.status === "sale" || ord.status === "done" ? "Accepted" : (ord.status === "invoiced" ? "Invoiced" : "Draft"),
              date: ord.createdAt ? new Date(ord.createdAt).toLocaleDateString("en-IN") : "Recent",
              status: ord.status || "Pending",
            })));
          } else {
            setRecentOrders([]);
          }
        }
      } catch (err) {
        console.error("Failed to load sales dashboard:", err);
      } finally {
        if (isMounted) setIsLoading(false);
      }
    }
    loadSalesDashboard();
    return () => { isMounted = false; };
  }, []);

  return (
    <DashboardLayout
      sidebarSections={salesSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Sales Executive Dashboard"
      pageName="Sales Dashboard"
      breadcrumbs={[{ label: "Sales", href: "/sales/dashboard" }, { label: "Executive Dashboard" }]}
      userName={session?.user?.name || "Executive"}
      userEmail={session?.user?.email || ""}
      userRole={session?.user?.role || "sales"}
      onSignOut={() => signOut({ callbackUrl: "/auth/sales" })}
    >
      <div className="space-y-8 font-mono min-w-0 max-w-full">
        {/* Header with KPI Title & Quick Action Buttons (UI Kit Pattern) */}
        <div className="flex flex-col gap-4 border-b border-border pb-6 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="font-mono text-[11px] uppercase text-muted-foreground">Sales · Operations</p>
            <h1 className="mt-1 font-sans text-3xl tracking-[-0.05em] text-foreground">
              Sales Operational Dashboard
            </h1>
            <p className="mt-1 font-mono text-sm text-muted-foreground">
              Live enterprise telemetry tracking sales bookings, pipeline conversion velocity, and customer billing.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              asChild
              size="sm"
            >
              <Link href="/sales/quotes">
                <Plus className="mr-1.5 h-4 w-4" />
                New Quotation
              </Link>
            </Button>
            <Button
              asChild
              variant="outline"
              size="sm"
            >
              <Link href="/sales/orders">
                <ShoppingCart className="mr-1.5 h-4 w-4 text-(--accent-blue)" />
                View Orders
              </Link>
            </Button>
            <Button
              asChild
              variant="outline"
              size="sm"
            >
              <Link href="/sales/visualization">
                <BarChart3 className="mr-1.5 h-4 w-4 text-(--accent-purple)" />
                Visualizations
              </Link>
            </Button>
          </div>
        </div>

        {/* ── 1. CORE KPI STAT CARDS (UI Kit Stat Cards Row) ── */}
        {isLoading ? (
          <StatsRowSkeleton count={4} />
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <FinanceStatCard
              title="Net Sales Revenue"
              value={
                salesKPIs.netRevenue >= 10000000
                  ? `₹${(salesKPIs.netRevenue / 10000000).toFixed(2)} Cr`
                  : `₹${salesKPIs.netRevenue.toLocaleString("en-IN")}`
              }
              icon={DollarSign}
              change={{
                value: `${salesKPIs.revenueGrowthMoM >= 0 ? "+" : ""}${salesKPIs.revenueGrowthMoM.toFixed(1)}%`,
                isPositive: salesKPIs.revenueGrowthMoM >= 0,
              }}
              accentColor="success"
            />
            <FinanceStatCard
              title="Active Q2C Pipeline"
              value={
                salesKPIs.openPipelineValue >= 10000000
                  ? `₹${(salesKPIs.openPipelineValue / 10000000).toFixed(2)} Cr`
                  : `₹${salesKPIs.openPipelineValue.toLocaleString("en-IN")}`
              }
              icon={TrendingUp}
              change={{
                value: `${salesKPIs.openQuotesCount} quotes`,
                isPositive: salesKPIs.openQuotesCount > 0,
              }}
              accentColor="warning"
            />
            <FinanceStatCard
              title="Average Order Value"
              value={`₹${salesKPIs.averageOrderValue.toLocaleString("en-IN")}`}
              icon={ShoppingCart}
              change={{
                value: `${salesKPIs.aovChange >= 0 ? "+" : ""}${salesKPIs.aovChange.toFixed(1)}%`,
                isPositive: salesKPIs.aovChange >= 0,
              }}
              accentColor="primary"
            />
            <FinanceStatCard
              title="Q2C Conversion Rate"
              value={`${salesKPIs.q2cConversionRate}%`}
              icon={Percent}
              change={{
                value: "Win Rate",
                isPositive: salesKPIs.q2cConversionRate >= 50,
              }}
              accentColor="muted"
            />
          </div>
        )}

        {/* ── 2. VISUAL TELEMETRY & ANALYTICS BANNER ── */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border border-border bg-card p-6">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center border border-(--accent-purple)/40 bg-(--accent-purple)/10 shrink-0">
              <BarChart3 className="h-5 w-5 text-(--accent-purple)" />
            </div>
            <div>
              <p className="font-sans text-base font-normal tracking-[-0.05em] text-foreground">
                Consolidated Sales Velocity & Revenue Analytics
              </p>
              <p className="mt-0.5 font-mono text-xs text-muted-foreground">
                Interactive timeline, daily order throughput, and status distribution charts.
              </p>
            </div>
          </div>
          <Button asChild size="sm">
            <Link href="/sales/visualization">
              View Visualizations
              <ArrowRight className="ml-1.5 h-4 w-4" />
            </Link>
          </Button>
        </div>

        {/* ── 4. PIPELINE STAGE CONVERSION FUNNEL & RECENT ORDERS TABLE ── */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* Q2C Pipeline Funnel */}
          <div className="border border-border bg-card p-5 lg:col-span-1">
            <div className="flex items-center justify-between border-b border-border pb-3 mb-4">
              <span className="font-sans text-base tracking-[-0.05em] text-foreground">
                Q2C Pipeline Progression
              </span>
              <GitBranch className="w-4 h-4 text-(--accent-purple)" />
            </div>

            <div className="space-y-4">
              {q2cPipelineStages.map((stg) => (
                <div key={stg.name} className="space-y-1.5 font-mono text-xs">
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">{stg.name}</span>
                    <span className="font-medium text-foreground">{stg.value}</span>
                  </div>
                  <div className="w-full h-1.5 bg-muted">
                    <div
                      className="h-full transition-all duration-300"
                      style={{
                        width: `${stg.percent}%`,
                        backgroundColor: stg.color,
                      }}
                    />
                  </div>
                  <div className="flex justify-between text-[11px] text-muted-foreground">
                    <span>{stg.count} Active Orders</span>
                    <span>{stg.percent}% conversion</span>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Recent High-Value Sales Orders Table */}
          <div className="border border-border bg-card p-5 lg:col-span-2 flex flex-col justify-between">
            <div>
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-border pb-3 mb-4">
                <div className="flex items-center gap-2">
                  <span className="font-sans text-base tracking-[-0.05em] text-foreground">
                    Recent Enterprise Sales Orders
                  </span>
                  <Badge variant="outline" className="border-(--positive)/40 text-(--positive)">
                    Live Feed
                  </Badge>
                </div>
                <Link
                  href="/sales/orders"
                  className="font-mono text-xs text-muted-foreground hover:text-foreground flex items-center gap-1 transition-colors"
                >
                  View All Orders <ArrowRight className="w-3.5 h-3.5" />
                </Link>
              </div>

              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Order ID</TableHead>
                    <TableHead>Client</TableHead>
                    <TableHead className="text-right">Amount</TableHead>
                    <TableHead>Stage</TableHead>
                    <TableHead>Status</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody className="font-mono text-[13px]">
                  {recentOrders.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={5} className="py-12 text-center text-muted-foreground font-mono">
                        No commercial orders found for this organization.
                      </TableCell>
                    </TableRow>
                  ) : (
                    recentOrders.map((ord) => (
                      <TableRow key={ord.id}>
                        <TableCell className="font-medium text-(--accent-purple)">
                          {ord.id}
                        </TableCell>
                        <TableCell className="text-muted-foreground">{ord.customer}</TableCell>
                        <TableCell className="text-right tabular-nums text-foreground">₹{ord.amount.toLocaleString("en-IN")}</TableCell>
                        <TableCell>
                          <Badge
                            variant="outline"
                            className={STAGE_TONE[ord.stage] || "border-border text-muted-foreground"}
                          >
                            {ord.stage}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-muted-foreground">{ord.status}</TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </div>

            <div className="pt-4 border-t border-border flex flex-col sm:flex-row justify-between sm:items-center gap-2 text-xs text-muted-foreground">
              <span>Showing 5 most recent commercial orders</span>
              <span className="text-foreground">Next scheduled billing batch: 24h</span>
            </div>
          </div>
        </div>
      </div>
    </DashboardLayout>
  );
}
