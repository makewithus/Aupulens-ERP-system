"use client";

import { useEffect, useState, useCallback } from "react";
import { cachedFetch } from "@/lib/api/cachedFetch";
import { useSession, signOut } from "next-auth/react";
import { useRouter } from "next/navigation";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { salesSidebarConfig } from "@/config/sidebar/sales";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { DashboardActionGroup, DASHBOARD_ACTION_BUTTON_CLASS, PAGE_EYEBROW_CLASS, PAGE_TITLE_CLASS } from "@/components/dashboard/DashboardActionGroup";
import Link from "next/link";
import {
  Truck,
  Users,
  PlusCircle,
  RefreshCw,
  ArrowRight,
  DollarSign,
  ShoppingCart,
  FileText,
} from "lucide-react";
import { StatsRowSkeleton, FullPageLoadingSkeleton } from "@/components/ui/loading-skeletons";
import { SalesVisualization } from "@/components/sales/SalesVisualization";
import { StatCard as FinanceStatCard } from "@/components/finance/StatCard";

interface SalesSummary {
  totalOrders: number;
  totalQuotations: number;
  totalRevenue: number;
  deliveriesPending: number;
  trends?: {
    revenue: number;
    orders: number;
    quotations: number;
  };
}

export default function SalesSummaryPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const [summary, setSummary] = useState<SalesSummary | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState("");

  const fetchSummary = useCallback(async () => {
    try {
      setIsLoading(true);
      const res = await cachedFetch("/api/sales/summary");
      if (!res.ok) throw new Error("Failed to load summary");
      const data = await res.json();
      setSummary(data);
    } catch (err) {
      console.error(err);
      setError("Failed to load sales summary");
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (status === "unauthenticated") {
      router.push("/auth/sales");
    }
  }, [status, router]);

  useEffect(() => {
    if (status === "authenticated") {
      fetchSummary();
    }
  }, [status, fetchSummary]);

  const formatTrend = (val?: number) => {
    if (val === undefined || val === null) return undefined;
    if (val === 0) return "No change";
    return val > 0 ? `+${val}% last 30d` : `${val}% last 30d`;
  };

  if (status === "loading" || status === "unauthenticated") {
    return <FullPageLoadingSkeleton />;
  }

  if (isLoading && !summary) {
    return (
      <DashboardLayout
        sidebarSections={salesSidebarConfig}
        companyName="Aupulens"
        dashboardTitle="Sales Dashboard"
        pageName="Overview"
        breadcrumbs={[
          { label: "Sales", href: "/sales/summary" },
          { label: "Overview" },
        ]}
        userName={session?.user?.name || "User"}
        userEmail={session?.user?.email || ""}
        userRole={session?.user?.role || "sales"}
        onSignOut={() => signOut({ callbackUrl: "/auth/sales" })}
      >
        <div className="space-y-6">
          <StatsRowSkeleton count={4} />
        </div>
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout
      sidebarSections={salesSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Sales Dashboard"
      pageName="Dashboard Overview"
      breadcrumbs={[
        { label: "Sales", href: "/sales/summary" },
        { label: "Overview" },
      ]}
      profilePath="/sales/profile"
      userName={session?.user?.name || ""}
      userEmail={session?.user?.email || ""}
      userRole={session?.user?.role}
      onSignOut={() => signOut({ callbackUrl: "/auth/sales" })}
      onRefresh={fetchSummary}
    >
      <div className="space-y-8 font-mono min-w-0 max-w-full">
        {/* Header Section (UI Kit Pattern) */}
        <div className="flex flex-col gap-4 border-b border-border pb-6 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0 max-w-2xl">
            <p className={PAGE_EYEBROW_CLASS}>Sales · Executive Overview</p>
            <h1 className={PAGE_TITLE_CLASS}>
              Good{" "}
              {new Date().getHours() < 12
                ? "Morning"
                : new Date().getHours() < 18
                  ? "Afternoon"
                  : "Evening"}
              , {session?.user?.name?.split(" ")[0] || "Team"}
            </h1>
            <p className="mt-1 font-mono text-sm text-muted-foreground">
              Sales performance overview for{" "}
              {new Date().toLocaleDateString("en-US", {
                weekday: "long",
                month: "long",
                day: "numeric",
              })}
              .
            </p>
          </div>
          <DashboardActionGroup count={1}>
            <Button
              onClick={fetchSummary}
              variant="outline"
              size="sm"
              className={DASHBOARD_ACTION_BUTTON_CLASS}
            >
              <RefreshCw className="h-3.5 w-3.5 shrink-0" />
              Refresh Data
            </Button>
          </DashboardActionGroup>
        </div>

        {error && (
          <div className="border border-(--negative)/40 bg-card p-4 font-mono text-sm text-(--negative-text)">
            {error}
          </div>
        )}

        {/* Stats Grid */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4 items-stretch">
          <FinanceStatCard
            title="Total Revenue (30d)"
            value={`₹${summary?.totalRevenue?.toLocaleString("en-IN") ?? 0}`}
            icon={DollarSign}
            change={summary?.trends?.revenue !== undefined ? {
              value: formatTrend(summary?.trends?.revenue) || "0%",
              isPositive: (summary?.trends?.revenue || 0) >= 0,
              label: null,
            } : undefined}
            accentColor="success"
          />
          <FinanceStatCard
            title="Orders (30d)"
            value={summary?.totalOrders ?? 0}
            icon={ShoppingCart}
            change={summary?.trends?.orders !== undefined ? {
              value: formatTrend(summary?.trends?.orders) || "0%",
              isPositive: (summary?.trends?.orders || 0) >= 0,
              label: null,
            } : undefined}
            accentColor="primary"
          />
          <FinanceStatCard
            title="Quotations (30d)"
            value={summary?.totalQuotations ?? 0}
            icon={FileText}
            change={summary?.trends?.quotations !== undefined ? {
              value: formatTrend(summary?.trends?.quotations) || "0%",
              isPositive: (summary?.trends?.quotations || 0) >= 0,
              label: null,
            } : undefined}
            accentColor="warning"
          />
          <FinanceStatCard
            title="Deliveries Pending"
            value={summary?.deliveriesPending ?? 0}
            icon={Truck}
            accentColor="muted"
          />
        </div>

        <div className="space-y-6">
          {/* Quick Actions Row */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {[
              { title: "Create Quotation", description: "Draft a new proposal", icon: PlusCircle, href: "/sales/quotations" },
              { title: "New Customer", description: "Register a new client", icon: Users, href: "/sales/customers" },
              { title: "Process Delivery", description: "Manage logistics", icon: Truck, href: "/sales/delivery-challans" },
            ].map((action) => (
              <Link key={action.title} href={action.href}>
                <div className="group border border-border bg-card p-5 h-full transition-colors hover:bg-muted/40 flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <action.icon className="h-5 w-5 text-muted-foreground" />
                    <div>
                      <p className="font-sans text-sm font-medium text-foreground">{action.title}</p>
                      <p className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground mt-0.5">{action.description}</p>
                    </div>
                  </div>
                  <ArrowRight className="h-4 w-4 text-muted-foreground transition-transform group-hover:translate-x-1" />
                </div>
              </Link>
            ))}
          </div>

          {/* Main Chart Section */}
          <div className="space-y-3 font-mono">
            <SalesVisualization
              title="Sales Performance Overview"
              availableDataTypes={[
                { value: "orders_trend", label: "Orders Trend" },
                { value: "revenue_trend", label: "Revenue Trend" },
                {
                  value: "quotation_to_order",
                  label: "Quotation → Order Conversion",
                },
                {
                  value: "status_breakdown",
                  label: "Order Status Breakdown",
                },
              ]}
              defaultDataType="orders_trend"
            />
          </div>
        </div>
      </div>
    </DashboardLayout>
  );
}
