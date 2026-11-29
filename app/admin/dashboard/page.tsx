"use client";

import { useEffect, useLayoutEffect, useState } from "react";
import dynamic from "next/dynamic";
import { useSession, signOut } from "next-auth/react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  DashboardActionGroup,
  DASHBOARD_ACTION_BUTTON_CLASS,
  PAGE_EYEBROW_CLASS,
  PAGE_SUBTITLE_CLASS,
  PAGE_TITLE_CLASS,
} from "@/components/dashboard/DashboardActionGroup";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { AuthSplash } from "@/components/dashboard/AuthSplash";
import { adminSidebarConfig } from "@/config/sidebar/admin";
import {
  TrendingUp,
  TrendingDown,
  Activity,
  BarChart3,
  ArrowRight,
} from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { DashboardStats } from "@/components/admin/DashboardStats";
import { DashboardMetrics } from "@/components/admin/DashboardMetrics";
import { NetProfitCard } from "@/components/admin/NetProfitCard";
import { DashboardCharts } from "@/components/admin/DashboardCharts";
import { BusinessHealthCard, BusinessHealthCardSkeleton } from "@/components/dashboard/BusinessHealthCard";
import { cachedFetch, peekCachedJson } from "@/lib/api/cachedFetch";
import { useEnabledModules } from "@/components/dashboard/hooks/useEnabledModules";

interface DashboardSummary {
  finance: {
    totalRevenue: number;
    revenueCurrentMonth: number;
    revenueChange: number;
    totalExpenses: number;
    expensesCurrentMonth: number;
    netIncome: number | null;
    profitAvailable: boolean;
    profitUnavailableReason: string | null;
    totalPayments: number;
    totalTransactions: number;
    draftInvoices: number;
  };
  sales: {
    totalOrders: number;
    ordersCurrentMonth: number;
    ordersChange: number;
    totalCustomers: number;
    newCustomersThisMonth: number;
  };
  inventory: {
    totalProducts: number;
    publishedProducts: number;
    draftProducts: number;
    totalStockTransfers: number;
  };
  manufacturing: {
    totalManufacturingOrders: number;
  };
  users: {
    totalUsers: number;
    activeUsers: number;
    inactiveUsers: number;
  };
  chartData: Array<{
    month: string;
    period?: string;
    revenue: number;
    orders: number;
  }>;
}

export default function AdminDashboard() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const [summary, setSummary] = useState<DashboardSummary | null>(null);
  const [healthRefreshKey, setHealthRefreshKey] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const { enabledModules, loaded: enabledModulesLoaded } = useEnabledModules(session?.user?.role === "admin");
  const visibleModules = enabledModulesLoaded ? (enabledModules ?? ["admin"]) : ["admin"];
  const useClientLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

  useClientLayoutEffect(() => {
    const cached = peekCachedJson<{ summary?: DashboardSummary }>("/api/admin/dashboard");
    if (cached?.summary) {
      setSummary(cached.summary);
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (status === "unauthenticated") {
      router.replace("/auth/admin");
    } else if (status === "authenticated") {
      if (
        session?.user?.role !== "admin" &&
        session?.user?.role !== "master-admin"
      ) {
        router.replace("/auth/admin");
      } else {
        fetchDashboardData();
      }
    }
  }, [status, session, router]);

  const fetchDashboardData = async (forceRefresh = false) => {
    const hasWarm = !forceRefresh && Boolean(peekCachedJson<{ summary?: DashboardSummary }>("/api/admin/dashboard")?.summary);
    if (!hasWarm) {
      setIsLoading(true);
    }
    try {
      const res = await cachedFetch(
        "/api/admin/dashboard",
        undefined,
        forceRefresh ? { force: true } : { ttl: 180_000 },
      );
      // A 401/403 here means the session is actually invalid even if the client
      // session state hasn't flipped yet — go to login instead of showing stale
      // dashboard chrome.
      if (res.status === 401 || res.status === 403) {
        router.replace("/auth/admin");
        return;
      }
      if (res.ok) {
        const data = await res.json();
        setSummary(data.summary);
        if (forceRefresh) {
          setHealthRefreshKey((key) => key + 1);
        }
      } else {
        setSummary(null);
      }
    } catch (error) {
      setSummary(null);
      console.error("Error fetching dashboard data:", error);
    } finally {
      setIsLoading(false);
    }
  };

  const formatCurrency = (amount: number) => {
    return new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: "INR",
      maximumFractionDigits: 0,
    }).format(amount);
  };

  const getChangeIndicator = (change: number) => {
    if (change > 0) {
      return {
        icon: TrendingUp,
        color: "text-emerald-600",
        bg: "bg-emerald-500/10",
      };
    } else if (change < 0) {
      return {
        icon: TrendingDown,
        color: "text-rose-600",
        bg: "bg-rose-500/10",
      };
    }
    return {
      icon: Activity,
      color: "text-muted-foreground",
      bg: "bg-muted",
    };
  };

  // Confirmed authenticated admin? Until we know, show a NEUTRAL splash — never
  // the dashboard chrome. This kills the "flash of dashboard then redirect to
  // login" for broken/expired sessions: they see the splash, then login.
  const isAuthorizedAdmin =
    status === "authenticated" &&
    (session?.user?.role === "admin" || session?.user?.role === "master-admin");

  if (status === "loading") return <AuthSplash />;
  if (!isAuthorizedAdmin) return <AuthSplash message="Redirecting to sign in…" />;

  // Authenticated admin from here — the data-loading skeleton (dashboard chrome)
  // is fine to show because auth is confirmed.
  if (isLoading) {
    return (
      <DashboardLayout
        sidebarSections={adminSidebarConfig}
        companyName="Aupulens"
        dashboardTitle="Admin"
        pageName="System Overview"
        userName={session?.user?.name || "Admin"}
        userEmail={session?.user?.email}
        userRole={session?.user?.role}
        onSignOut={() => signOut({ callbackUrl: "/auth/admin" })}
        onRefresh={fetchDashboardData}
        profilePath="/admin/profile"
      >
        <div className="space-y-6">
          {/* Header Skeleton */}
          <div className="space-y-1">
            <Skeleton className="h-[48px] w-[300px] md:h-[56px] md:w-[450px]" />
          </div>

          {/* AI Business Health Skeleton */}
          <BusinessHealthCardSkeleton />

          {/* Stats Cards Skeleton (6 items) */}
          <div className="grid grid-cols-1 gap-1 md:grid-cols-2 lg:grid-cols-3">
            {Array.from({ length: 6 }).map((_, i) => (
              <Card key={i} className="border-0 shadow-none">
                <CardContent className="p-8">
                  <div className="space-y-4">
                    <Skeleton className="h-3 w-[100px]" />
                    <Skeleton className="h-14 w-[160px]" />
                    <Skeleton className="h-4 w-[140px]" />
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>

          {/* Charts Skeleton (3 items) */}
          <div className="grid grid-cols-1 gap-1 lg:grid-cols-3">
            {Array.from({ length: 3 }).map((_, i) => (
              <Card key={i} className="border-0 bg-transparent p-6 h-[380px] flex flex-col justify-between shadow-none">
                <div>
                  <Skeleton className="h-4 w-[120px] mb-2" />
                  <Skeleton className="h-3 w-[150px] mb-6" />
                  <Skeleton className="h-10 w-[200px]" />
                </div>
                <div className="h-[150px] w-full flex items-end gap-2 pt-4">
                  {Array.from({ length: 6 }).map((_, j) => (
                    <Skeleton key={j} className="flex-1 h-[60%] last:h-[90%] odd:h-[40%] rounded-none" />
                  ))}
                </div>
              </Card>
            ))}
          </div>

          {/* Net Profit Card Skeleton (Full Width) */}
          <Card className="p-8 border-0 shadow-none flex flex-col items-center justify-center h-[200px]">
            <Skeleton className="h-4 w-[150px] mb-4" />
            <Skeleton className="h-12 w-[240px] mb-3" />
            <Skeleton className="h-3.5 w-[180px]" />
          </Card>

          {/* Bottom Metrics Skeleton (4 items) */}
          <div className="grid grid-cols-1 gap-1 md:grid-cols-2 lg:grid-cols-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <Card key={i} className="border-0 shadow-none p-6">
                <Skeleton className="h-4 w-[100px] mb-4" />
                <Skeleton className="h-8 w-[150px] mb-2" />
                <Skeleton className="h-3.5 w-[130px]" />
              </Card>
            ))}
          </div>
        </div>
      </DashboardLayout>
    );
  }

  if (!summary) {
    return (
      <DashboardLayout
        sidebarSections={adminSidebarConfig}
        companyName="Aupulens"
        dashboardTitle="Admin"
        pageName="System Overview"
        userName={session?.user?.name || ""}
        userEmail={session?.user?.email || ""}
        userRole={session?.user?.role}
        onSignOut={() => signOut({ callbackUrl: "/auth/admin" })}
        onRefresh={fetchDashboardData}
        profilePath="/admin/profile"
      >
        <div className="h-[60vh] flex flex-col items-center justify-center opacity-20">
          <Activity className="h-24 w-24 mb-4" />
          <p className="text-sm font-mono uppercase tracking-wider text-muted-foreground">
            Dashboard could not be loaded. Use refresh to retry.
          </p>
        </div>
      </DashboardLayout>
    );
  }

  const revenueIndicator = getChangeIndicator(summary.finance.revenueChange);
  const ordersIndicator = getChangeIndicator(summary.sales.ordersChange);

  return (
    <DashboardLayout
      sidebarSections={adminSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Admin"
      pageName="System Overview"
      breadcrumbs={[
        { label: "Dashboard", href: "/admin/dashboard" },
        { label: "Overview" },
      ]}
      userName={session?.user?.name || ""}
      userEmail={session?.user?.email || ""}
      userRole={session?.user?.role}
      onSignOut={() => signOut({ callbackUrl: "/auth/admin" })}
      onRefresh={() => fetchDashboardData(true)}
      profilePath="/admin/profile"
    >
      <div className="space-y-6">

        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between pb-6 border-b border-border">
          <div className="min-w-0 max-w-2xl space-y-1">
            <span className={PAGE_EYEBROW_CLASS}>
              Admin Console
            </span>
            <h1 className={PAGE_TITLE_CLASS}>
              System Overview
            </h1>
            <p className={PAGE_SUBTITLE_CLASS}>
              Cross-module telemetry, system health, and high-level enterprise metrics.
            </p>
          </div>
          <DashboardActionGroup count={1}>
            <Button asChild variant="outline" size="sm" className={DASHBOARD_ACTION_BUTTON_CLASS}>
              <Link href="/admin/analytics">
                <BarChart3 className="h-3.5 w-3.5 shrink-0" />
                Cross-System Analytics
              </Link>
            </Button>
          </DashboardActionGroup>
        </div>

        <BusinessHealthCard refreshKey={healthRefreshKey} />

        <DashboardStats
          summary={summary}
          formatCurrency={formatCurrency}
          revenueIndicator={revenueIndicator}
          ordersIndicator={ordersIndicator}
          enabledModules={visibleModules}
        />

        <DashboardCharts
          summary={summary}
          formatCurrency={formatCurrency}
          enabledModules={visibleModules}
        />

        {visibleModules.includes("finance") && (
          <NetProfitCard
            summary={summary}
            formatCurrency={formatCurrency}
          />
        )}

        <DashboardMetrics
          summary={summary}
          formatCurrency={formatCurrency}
          enabledModules={visibleModules}
        />
      </div>
    </DashboardLayout>
  );
}
