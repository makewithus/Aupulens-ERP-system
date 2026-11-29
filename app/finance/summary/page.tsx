"use client";

import { useEffect, useLayoutEffect, useState, useCallback, useMemo } from "react";
import dynamic from "next/dynamic";
import { Skeleton } from "@/components/ui/skeleton";
import { cachedFetch, peekCachedJson } from "@/lib/api/cachedFetch";
import { useSession, signOut } from "next-auth/react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { financeSidebarConfig } from "@/config/sidebar/finance";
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
  Table,
  TableHeader,
  TableBody,
  TableHead,
  TableRow,
  TableCell,
} from "@/components/ui/table";
import { StatsRowSkeleton } from "@/components/ui/loading-skeletons";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import {
  TrendingUp,
  DollarSign,
  Wallet,
  Receipt,
  CreditCard,
  Activity,
  FileText,
  Undo2,
  Users,
  Scale,
  RefreshCw,
  Plus,
  Landmark,
  ArrowRight,
  BarChart3,
} from "lucide-react";
import { StatCard as FinanceStatCard } from "@/components/finance/StatCard";
import {
  getWorkingCapitalBadge,
  getCashRunwayBadge,
  getOperatingMarginBadge,
} from "@/lib/finance/solvencyBadges";

const AnalyticsExplorerChart = dynamic(
  () => import("@/components/charts/AnalyticsExplorerChart").then((m) => m.AnalyticsExplorerChart),
  { ssr: false, loading: () => <Skeleton className="h-[640px] w-full rounded-none" /> },
);

interface AgingBucket {
  label: string;
  amount: number;
  risk: string;
}

interface FinanceSummary {
  revenue: { current: number; previous: number; change: number };
  expenses: { current: number; previous: number; change: number };
  netIncome: { current: number; previous: number; change: number };
  cashFlow: { current: number; previous: number; change: number };
  accountsReceivable: {
    total: number;
    overdue: number;
    buckets?: AgingBucket[];
  };
  accountsPayable: {
    total: number;
    overdue: number;
    buckets?: AgingBucket[];
  };
  matrices?: {
    workingCapital: number;
    // null: no data to calculate it from (shown as "No data", never as zero).
    currentRatio: number | null;
    quickRatio: number | null;
    profitMargin: number | null;
    operatingMargin: number | null;
    cashRunway: number | null;
    ebitda: number | null;
    avgCollectionPeriod: number | null;
    payablesTurnover: number | null;
    effectiveCash: number | null;
  };
  expenseBreakdown?: Array<{ name: string; value: number }>;
  monthlyPerformance?: Array<{
    date: string;
    revenue: number;
    expenses: number;
    value: number;
    net: number;
  }>;
  revenueTimeline?: Array<{
    date: string;
    value: number;
    inflow?: number;
    outflow?: number;
    net?: number;
  }>;
  recentTransactions?: {
    bills: Array<{
      _id: string;
      name: string;
      partner: string;
      amount: number;
      state: string;
      date: string;
    }>;
    invoices: Array<{
      _id: string;
      name: string;
      partner: string;
      amount: number;
      state: string;
      date: string;
    }>;
    expenses: Array<{
      _id: string;
      name: string;
      employee: string;
      amount: number;
      status: string;
      date: string;
    }>;
    returns: Array<{
      _id: string;
      name: string;
      partner: string;
      status: string;
      date: string;
    }>;
  };
}

const inr = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 });

const STATUS_TONE: Record<string, string> = {
  posted: "border-(--positive)/40 text-(--positive)",
  approved: "border-(--positive)/40 text-(--positive)",
  done: "border-(--positive)/40 text-(--positive)",
  paid: "border-(--positive)/40 text-(--positive)",
  draft: "border-border text-muted-foreground",
  pending: "border-(--warning)/40 text-(--warning)",
  rejected: "border-(--negative)/40 text-(--negative-text)",
  cancelled: "border-(--negative)/40 text-(--negative-text)",
};

const RISK_TONE: Record<string, { badge: string; bar: string }> = {
  low: { badge: "border-(--positive)/40 text-(--positive)", bar: "bg-(--positive)" },
  medium: { badge: "border-(--warning)/40 text-(--warning)", bar: "bg-(--warning)" },
  high: { badge: "border-(--accent-purple)/40 text-(--accent-purple)", bar: "bg-(--accent-purple)" },
  critical: { badge: "border-(--negative)/40 text-(--negative-text)", bar: "bg-(--negative-text)" },
};

export default function FinanceSummaryPage() {
  const { data: session, status } = useSession();
  const router = useRouter();

  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState("");
  const [summary, setSummary] = useState<FinanceSummary | null>(null);
  const useClientLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

  useClientLayoutEffect(() => {
    const cached = peekCachedJson<{ summary?: FinanceSummary }>("/api/finance/summary");
    if (cached?.summary) {
      setSummary(cached.summary);
      setIsLoading(false);
    }
  }, []);

  const fetchSummary = useCallback(async () => {
    const hasWarm = Boolean(peekCachedJson<{ summary?: FinanceSummary }>("/api/finance/summary")?.summary);
    try {
      if (!hasWarm) {
        setIsLoading(true);
      }
      const res = await cachedFetch("/api/finance/summary");
      if (!res.ok) throw new Error("Failed to fetch summary");
      const data = await res.json();
      setSummary(data.summary);
      setError("");
    } catch (err) {
      console.error("Error fetching summary:", err);
      setError("Failed to load financial summary");
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (status === "authenticated") {
      fetchSummary();
    }
  }, [status, router, fetchSummary]);

  const formatCurrency = (amount?: number) => {
    const value = typeof amount === "number" && !isNaN(amount) ? amount : 0;
    return inr.format(value);
  };

  const formatCompactCurrency = (amount?: number) => {
    const value = typeof amount === "number" && !isNaN(amount) ? amount : 0;
    if (Math.abs(value) >= 10000000) {
      return `₹${(value / 10000000).toFixed(2)} Cr`;
    }
    if (Math.abs(value) >= 100000) {
      return `₹${(value / 100000).toFixed(2)} L`;
    }
    return formatCurrency(value);
  };

  return (
    <DashboardLayout
      sidebarSections={financeSidebarConfig}
      dashboardTitle="Finance"
      pageName="Dashboard"
      breadcrumbs={[{ label: "Finance" }, { label: "Executive Dashboard" }]}
      userName={session?.user?.name || "Finance Admin"}
      userEmail={session?.user?.email || ""}
      userRole={session?.user?.role}
      onSignOut={() => signOut({ callbackUrl: "/auth/finance" })}
      onRefresh={fetchSummary}
      profilePath="/finance/profile"
    >
      <div className="space-y-8 font-mono min-w-0 max-w-full">
        {/* ── 1. HEADER & QUICK ACTION TOOLBAR (UI Kit Page Header pattern) ── */}
        <div className="flex flex-col gap-5 border-b border-border pb-6 xl:flex-row xl:items-center xl:justify-between">
          <div className="min-w-0 flex-1 max-w-xl">
            <p className={PAGE_EYEBROW_CLASS}>Finance · Executive Overview</p>
            <h1 className={PAGE_TITLE_CLASS}>
              Financial Intelligence Dashboard
            </h1>
            <p className={PAGE_SUBTITLE_CLASS}>
              Consolidated financial run-rate, cash flow dynamics, liquidity ratios, and real-time ledger intelligence.
            </p>
          </div>

          <DashboardActionGroup count={5}>
            <Button
              asChild
              size="sm"
              className={DASHBOARD_ACTION_BUTTON_CLASS}
            >
              <Link href="/finance/accounting/journal-entries">
                <Plus className="h-3.5 w-3.5 shrink-0" />
                New Journal Voucher
              </Link>
            </Button>
            <Button
              asChild
              variant="outline"
              size="sm"
              className={DASHBOARD_ACTION_BUTTON_CLASS}
            >
              <Link href="/finance/accounting/bank-reconciliation">
                <Landmark className="h-3.5 w-3.5 shrink-0 text-(--accent-blue)" />
                Bank Reconciliation
              </Link>
            </Button>
            <Button
              asChild
              variant="outline"
              size="sm"
              className={DASHBOARD_ACTION_BUTTON_CLASS}
            >
              <Link href="/finance/accounting/profit-loss">
                <Scale className="h-3.5 w-3.5 shrink-0 text-(--accent-purple)" />
                Profit &amp; Loss
              </Link>
            </Button>
            <Button
              asChild
              variant="outline"
              size="sm"
              className={DASHBOARD_ACTION_BUTTON_CLASS}
            >
              <Link href="/finance/analytics">
                <BarChart3 className="h-3.5 w-3.5 shrink-0 text-(--positive)" />
                Analytics Explorer
              </Link>
            </Button>
            <Button
              onClick={fetchSummary}
              variant="outline"
              size="sm"
              aria-label="Refresh ledger data"
              title="Refresh ledger data"
              className={cn(DASHBOARD_ACTION_BUTTON_CLASS, "xl:w-9 xl:px-0")}
            >
              <RefreshCw className={cn("h-3.5 w-3.5 shrink-0", isLoading && "animate-spin")} />
              <span className="xl:hidden">Refresh</span>
            </Button>
          </DashboardActionGroup>
        </div>

        {error && (
          <div className="border border-(--negative)/40 bg-card p-4 font-mono text-sm text-(--negative-text)">
            {error}
          </div>
        )}

        {/* ── 2. TOP 4 CORE KPI STAT CARDS (UI Kit Stat Cards Row) ── */}
        {isLoading ? (
          <StatsRowSkeleton count={4} />
        ) : summary ? (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4 items-stretch">
            <FinanceStatCard
              title="Revenue (30D)"
              value={formatCurrency(summary.revenue.current)}
              icon={DollarSign}
              change={{
                value: `${summary.revenue.change >= 0 ? "+" : ""}${summary.revenue.change.toFixed(1)}%`,
                isPositive: summary.revenue.change >= 0,
              }}
              accentColor="success"
              className="chart-animate-in chart-delay-1"
            />
            <FinanceStatCard
              title="Operating Expenses"
              value={formatCurrency(summary.expenses.current)}
              icon={CreditCard}
              change={{
                value: `${summary.expenses.change >= 0 ? "+" : ""}${summary.expenses.change.toFixed(1)}%`,
                isPositive: summary.expenses.change <= 0,
              }}
              accentColor="destructive"
              className="chart-animate-in chart-delay-2"
            />
            <FinanceStatCard
              title="Net Operating Income"
              value={formatCurrency(summary.netIncome.current)}
              icon={Wallet}
              change={{
                value: `${summary.netIncome.change >= 0 ? "+" : ""}${summary.netIncome.change.toFixed(1)}%`,
                isPositive: summary.netIncome.change >= 0,
              }}
              accentColor="warning"
              className="chart-animate-in chart-delay-3"
            />
            <FinanceStatCard
              title="Operating Cash Flow"
              value={formatCurrency(summary.cashFlow.current)}
              icon={Activity}
              change={{
                value: `${summary.cashFlow.change >= 0 ? "+" : ""}${summary.cashFlow.change.toFixed(1)}%`,
                isPositive: summary.cashFlow.change >= 0,
              }}
              accentColor="primary"
              className="chart-animate-in chart-delay-4"
            />
          </div>
        ) : null}

        {/* ── 3. VISUAL TELEMETRY & ANALYTICS EXPLORER ── */}
        <div className="space-y-3 font-mono">
          <div className="border-b border-border pb-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <p className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                Charts &amp; Analytics
              </p>
              <h2 className="mt-1 font-sans text-2xl tracking-[-0.05em] text-foreground">
                Consolidated Run-Rate &amp; Cash Velocity
              </h2>
              <p className="mt-1 font-mono text-[13px] text-muted-foreground">
                Interactive historical explorer. Scroll to zoom, drag to pan, use the navigator strip to jump through history.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Button asChild variant="outline" size="sm">
                <Link href="/finance/analytics">
                  Full Analytics Explorer
                  <ArrowRight className="ml-1.5 h-4 w-4" />
                </Link>
              </Button>
            </div>
          </div>

          <AnalyticsExplorerChart
            defaultType="area"
            data={summary?.revenueTimeline}
            metricLabel="Financial Inflow"
            loading={isLoading && !summary}
            error={error}
          />
        </div>

        {/* ── 5. SOLVENCY, LIQUIDITY & CAPITAL HEALTH MATRIX ── */}
        <div className="space-y-4">
          <div className="border-b border-border pb-2 flex items-center justify-between">
            <h2 className="font-sans text-xl tracking-[-0.05em] text-foreground">
              Solvency & Capital Health Matrix
            </h2>
            <span className="font-mono text-[11px] text-muted-foreground uppercase">
              Balance Sheet & Cash Flow Ratios
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {/* Working Capital */}
            {(() => {
              const wcBadge = getWorkingCapitalBadge(summary?.matrices?.workingCapital);
              return (
                <div className="border border-border bg-card p-5 chart-animate-in chart-delay-1">
                  <div className="flex justify-between items-start">
                    <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                      Net Working Capital
                    </span>
                    <span className="h-2 w-2 rounded-full bg-(--positive)" />
                  </div>
                  <div className={cn("mt-3 font-mono text-2xl font-medium tabular-nums", wcBadge.valueClassName)}>
                    {summary?.matrices?.workingCapital == null ? "No data" : formatCompactCurrency(summary.matrices.workingCapital)}
                  </div>
                  <div className="mt-3 flex items-center justify-between text-xs text-muted-foreground">
                    <span>Receivables less Payables</span>
                    <Badge variant="outline" className={wcBadge.className}>{wcBadge.label}</Badge>
                  </div>
                </div>
              );
            })()}

            {/* Current Ratio */}
            <div className="border border-border bg-card p-5 chart-animate-in chart-delay-2">
              <div className="flex justify-between items-start">
                <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                  Current Liquidity Ratio
                </span>
                <span className="h-2 w-2 rounded-full bg-(--accent-blue)" />
              </div>
              <div className={cn("mt-3 font-mono text-2xl font-medium tabular-nums", summary?.matrices?.currentRatio == null ? "text-muted-foreground" : "text-(--accent-blue)")}>
                {summary?.matrices?.currentRatio == null ? "No data" : `${summary.matrices.currentRatio.toFixed(2)}x`}
              </div>
              <div className="mt-3 flex items-center justify-between text-xs text-muted-foreground">
                <span>Benchmark: &gt; 1.50x</span>
                <Badge
                  variant="outline"
                  className={
                    summary?.matrices?.currentRatio == null
                      ? "border-border text-muted-foreground"
                      : summary.matrices.currentRatio >= 1.5
                        ? "border-(--positive)/40 text-(--positive)"
                        : "border-(--warning)/40 text-(--warning)"
                  }
                >
                  {summary?.matrices?.currentRatio == null ? "No data" : summary.matrices.currentRatio >= 1.5 ? "Healthy" : "Watch"}
                </Badge>
              </div>
            </div>

            {/* Cash Runway */}
            {(() => {
              const runwayBadge = getCashRunwayBadge(summary?.matrices?.cashRunway);
              return (
                <div className="border border-border bg-card p-5 chart-animate-in chart-delay-3">
                  <div className="flex justify-between items-start">
                    <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                      Effective Cash Runway
                    </span>
                    <span className="h-2 w-2 rounded-full bg-(--accent-purple)" />
                  </div>
                  <div className={cn("mt-3 font-mono text-2xl font-medium tabular-nums", runwayBadge.valueClassName)}>
                    {summary?.matrices?.cashRunway == null ? "No data" : `${summary.matrices.cashRunway.toFixed(1)} Months`}
                  </div>
                  <div className="mt-3 flex items-center justify-between text-xs text-muted-foreground">
                    <span>Liquid: {summary?.matrices?.effectiveCash == null ? "No data" : formatCompactCurrency(summary.matrices.effectiveCash)}</span>
                    <Badge variant="outline" className={runwayBadge.className}>{runwayBadge.label}</Badge>
                  </div>
                </div>
              );
            })()}

            {/* Operating Margin */}
            {(() => {
              const marginBadge = getOperatingMarginBadge(summary?.matrices?.operatingMargin);
              return (
                <div className="border border-border bg-card p-5 chart-animate-in chart-delay-4">
                  <div className="flex justify-between items-start">
                    <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
                      Operating Profit Margin
                    </span>
                    <span className="h-2 w-2 rounded-full bg-(--warning)" />
                  </div>
                  <div className={cn("mt-3 font-mono text-2xl font-medium tabular-nums", marginBadge.valueClassName)}>
                    {summary?.matrices?.operatingMargin == null ? "No data" : `${summary.matrices.operatingMargin.toFixed(1)}%`}
                  </div>
                  <div className="mt-3 flex items-center justify-between text-xs text-muted-foreground">
                    <span>EBITDA: {summary?.matrices?.ebitda == null ? "No data" : formatCompactCurrency(summary.matrices.ebitda)}</span>
                    <Badge variant="outline" className={marginBadge.className}>{marginBadge.label}</Badge>
                  </div>
                </div>
              );
            })()}
          </div>
        </div>

        {/* ── 6. AGED RECEIVABLES VS AGED PAYABLES RISK BARS ── */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Accounts Receivable Aging */}
          <Card className="rounded-none border-border bg-card shadow-none">
            <CardHeader className="pb-3 border-b border-border flex flex-row items-center justify-between">
              <div>
                <CardTitle className="font-sans text-lg tracking-[-0.05em] text-foreground">
                  Accounts Receivable Aging Risk
                </CardTitle>
                <p className="font-mono text-[12px] text-muted-foreground mt-0.5">
                  Outstanding: {formatCurrency(summary?.accountsReceivable?.total)} · Overdue: {formatCurrency(summary?.accountsReceivable?.overdue)}
                </p>
              </div>
              <Button asChild variant="outline" size="sm">
                <Link href="/finance/accounting/aged-partner">
                  Details <ArrowRight className="ml-1 h-3.5 w-3.5" />
                </Link>
              </Button>
            </CardHeader>
            <CardContent className="p-5 space-y-4">
              {summary?.accountsReceivable?.buckets && summary.accountsReceivable.buckets.length > 0 ? (
                summary.accountsReceivable.buckets.map((b, idx) => {
                  const total = summary?.accountsReceivable?.total || 1;
                  const pct = total > 0 ? Math.min(100, Math.round((b.amount / total) * 100)) : 0;
                  const tone = RISK_TONE[b.risk] || RISK_TONE.low;
                  return (
                    <div key={idx} className="space-y-1.5 font-mono">
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-foreground">{b.label}</span>
                        <div className="flex items-center gap-2">
                          <span className="tabular-nums">{formatCurrency(b.amount)}</span>
                          <Badge variant="outline" className={tone.badge}>
                            {pct}%
                          </Badge>
                        </div>
                      </div>
                      <div className="w-full h-1.5 bg-muted">
                        <div
                          className={cn("h-full transition-all duration-300", tone.bar)}
                          style={{ width: `${Math.max(pct, b.amount > 0 ? 3 : 0)}%` }}
                        />
                      </div>
                    </div>
                  );
                })
              ) : (
                <div className="text-center py-6 text-xs text-muted-foreground">
                  No receivable aging records available
                </div>
              )}
            </CardContent>
          </Card>

          {/* Accounts Payable Aging */}
          <Card className="rounded-none border-border bg-card shadow-none">
            <CardHeader className="pb-3 border-b border-border flex flex-row items-center justify-between">
              <div>
                <CardTitle className="font-sans text-lg tracking-[-0.05em] text-foreground">
                  Accounts Payable Maturity Schedule
                </CardTitle>
                <p className="font-mono text-[12px] text-muted-foreground mt-0.5">
                  Obligations: {formatCurrency(summary?.accountsPayable?.total)} · Overdue: {formatCurrency(summary?.accountsPayable?.overdue)}
                </p>
              </div>
              <Button asChild variant="outline" size="sm">
                <Link href="/finance/payables">
                  Details <ArrowRight className="ml-1 h-3.5 w-3.5" />
                </Link>
              </Button>
            </CardHeader>
            <CardContent className="p-5 space-y-4">
              {summary?.accountsPayable?.buckets && summary.accountsPayable.buckets.length > 0 ? (
                summary.accountsPayable.buckets.map((b, idx) => {
                  const total = summary?.accountsPayable?.total || 1;
                  const pct = total > 0 ? Math.min(100, Math.round((b.amount / total) * 100)) : 0;
                  const tone = RISK_TONE[b.risk] || RISK_TONE.critical;
                  return (
                    <div key={idx} className="space-y-1.5 font-mono">
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-foreground">{b.label}</span>
                        <div className="flex items-center gap-2">
                          <span className="tabular-nums">{formatCurrency(b.amount)}</span>
                          <Badge variant="outline" className={tone.badge}>
                            {pct}%
                          </Badge>
                        </div>
                      </div>
                      <div className="w-full h-1.5 bg-muted">
                        <div
                          className={cn("h-full transition-all duration-300", tone.bar)}
                          style={{ width: `${Math.max(pct, b.amount > 0 ? 3 : 0)}%` }}
                        />
                      </div>
                    </div>
                  );
                })
              ) : (
                <div className="text-center py-6 text-xs text-muted-foreground">
                  No payable aging records available
                </div>
              )}
            </CardContent>
          </Card>
        </div>

        {/* ── 7. RECENT OPERATIONAL DOCUMENTS & TRANSACTIONS (UI Kit Table Pattern) ── */}
        {!isLoading && summary && summary.recentTransactions && (
          <div className="space-y-4 pt-2">
            <div className="border-b border-border pb-2">
              <h3 className="font-sans text-xl tracking-[-0.05em] text-foreground">
                Recent Financial Documents & Vouchers
              </h3>
              <p className="font-mono text-[12px] text-muted-foreground mt-0.5">
                Activity streams across vendor billing, client invoicing, employee expenses, and return adjustments.
              </p>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              {/* Recent Bills */}
              <div className="border border-border bg-card">
                <div className="p-4 border-b border-border flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Receipt className="h-4 w-4 text-(--negative-text)" />
                    <span className="font-sans text-base tracking-[-0.05em] text-foreground">
                      Recent Vendor Bills
                    </span>
                  </div>
                  <Button asChild variant="ghost" size="sm" className="h-7 text-xs">
                    <Link href="/finance/bills">View All &rarr;</Link>
                  </Button>
                </div>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Bill Ref</TableHead>
                      <TableHead>Vendor</TableHead>
                      <TableHead className="text-right">Amount</TableHead>
                      <TableHead>Status</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody className="font-mono text-[13px]">
                    {summary.recentTransactions.bills.length > 0 ? (
                      summary.recentTransactions.bills.map((bill) => (
                        <TableRow
                          key={bill._id}
                          onClick={() => router.push("/finance/bills")}
                          className="cursor-pointer"
                        >
                          <TableCell className="font-medium">{bill.name}</TableCell>
                          <TableCell className="text-muted-foreground">{bill.partner}</TableCell>
                          <TableCell className="text-right tabular-nums">{formatCurrency(bill.amount)}</TableCell>
                          <TableCell>
                            <Badge variant="outline" className={STATUS_TONE[bill.state] || "border-border text-muted-foreground"}>
                              {bill.state}
                            </Badge>
                          </TableCell>
                        </TableRow>
                      ))
                    ) : (
                      <TableRow>
                        <TableCell colSpan={4} className="py-8 text-center text-muted-foreground">
                          No recent vendor bills
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              </div>

              {/* Recent Invoices */}
              <div className="border border-border bg-card">
                <div className="p-4 border-b border-border flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <FileText className="h-4 w-4 text-(--accent-blue)" />
                    <span className="font-sans text-base tracking-[-0.05em] text-foreground">
                      Recent Customer Invoices
                    </span>
                  </div>
                  <Button asChild variant="ghost" size="sm" className="h-7 text-xs">
                    <Link href="/finance/invoices">View All &rarr;</Link>
                  </Button>
                </div>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Invoice Ref</TableHead>
                      <TableHead>Customer</TableHead>
                      <TableHead className="text-right">Amount</TableHead>
                      <TableHead>Status</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody className="font-mono text-[13px]">
                    {summary.recentTransactions.invoices.length > 0 ? (
                      summary.recentTransactions.invoices.map((inv) => (
                        <TableRow
                          key={inv._id}
                          onClick={() => router.push("/finance/invoices")}
                          className="cursor-pointer"
                        >
                          <TableCell className="font-medium">{inv.name}</TableCell>
                          <TableCell className="text-muted-foreground">{inv.partner}</TableCell>
                          <TableCell className="text-right tabular-nums">{formatCurrency(inv.amount)}</TableCell>
                          <TableCell>
                            <Badge variant="outline" className={STATUS_TONE[inv.state] || "border-border text-muted-foreground"}>
                              {inv.state}
                            </Badge>
                          </TableCell>
                        </TableRow>
                      ))
                    ) : (
                      <TableRow>
                        <TableCell colSpan={4} className="py-8 text-center text-muted-foreground">
                          No recent customer invoices
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              </div>

              {/* Recent Expenses */}
              <div className="border border-border bg-card">
                <div className="p-4 border-b border-border flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <CreditCard className="h-4 w-4 text-(--accent-purple)" />
                    <span className="font-sans text-base tracking-[-0.05em] text-foreground">
                      Recent Employee Expenses
                    </span>
                  </div>
                  <Button asChild variant="ghost" size="sm" className="h-7 text-xs">
                    <Link href="/finance/expenses">View All &rarr;</Link>
                  </Button>
                </div>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Expense Ref</TableHead>
                      <TableHead>Employee</TableHead>
                      <TableHead className="text-right">Amount</TableHead>
                      <TableHead>Status</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody className="font-mono text-[13px]">
                    {summary.recentTransactions.expenses.length > 0 ? (
                      summary.recentTransactions.expenses.map((exp) => (
                        <TableRow
                          key={exp._id}
                          onClick={() => router.push("/finance/expenses")}
                          className="cursor-pointer"
                        >
                          <TableCell className="font-medium">{exp.name}</TableCell>
                          <TableCell className="text-muted-foreground">{exp.employee}</TableCell>
                          <TableCell className="text-right tabular-nums">{formatCurrency(exp.amount)}</TableCell>
                          <TableCell>
                            <Badge variant="outline" className={STATUS_TONE[exp.status] || "border-border text-muted-foreground"}>
                              {exp.status}
                            </Badge>
                          </TableCell>
                        </TableRow>
                      ))
                    ) : (
                      <TableRow>
                        <TableCell colSpan={4} className="py-8 text-center text-muted-foreground">
                          No recent expenses
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              </div>

              {/* Recent Returns */}
              <div className="border border-border bg-card">
                <div className="p-4 border-b border-border flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Undo2 className="h-4 w-4 text-(--warning)" />
                    <span className="font-sans text-base tracking-[-0.05em] text-foreground">
                      Recent Return Adjustments
                    </span>
                  </div>
                  <Button asChild variant="ghost" size="sm" className="h-7 text-xs">
                    <Link href="/finance/returns">View All &rarr;</Link>
                  </Button>
                </div>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Return Ref</TableHead>
                      <TableHead>Partner</TableHead>
                      <TableHead className="text-right">Date</TableHead>
                      <TableHead>Status</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody className="font-mono text-[13px]">
                    {summary.recentTransactions.returns.length > 0 ? (
                      summary.recentTransactions.returns.map((ret) => (
                        <TableRow
                          key={ret._id}
                          onClick={() => router.push("/finance/returns")}
                          className="cursor-pointer"
                        >
                          <TableCell className="font-medium">{ret.name}</TableCell>
                          <TableCell className="text-muted-foreground">{ret.partner}</TableCell>
                          <TableCell className="text-right tabular-nums text-muted-foreground">
                            {new Date(ret.date).toLocaleDateString("en-IN")}
                          </TableCell>
                          <TableCell>
                            <Badge variant="outline" className={STATUS_TONE[ret.status] || "border-border text-muted-foreground"}>
                              {ret.status}
                            </Badge>
                          </TableCell>
                        </TableRow>
                      ))
                    ) : (
                      <TableRow>
                        <TableCell colSpan={4} className="py-8 text-center text-muted-foreground">
                          No recent return adjustments
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              </div>
            </div>
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
