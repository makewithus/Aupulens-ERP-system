'use client';

import { useEffect, useState, useCallback, useMemo } from 'react';
import { useSession, signOut } from 'next-auth/react';
import Link from 'next/link';
import { DashboardLayout } from '@/components/dashboard/DashboardLayout';
import { salesSidebarConfig } from '@/config/sidebar/sales';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { DashboardActionGroup, DASHBOARD_ACTION_BUTTON_CLASS, PAGE_EYEBROW_CLASS, PAGE_SUBTITLE_CLASS, PAGE_TITLE_CLASS } from '@/components/dashboard/DashboardActionGroup';
import { ArrowLeft, RefreshCw } from 'lucide-react';
import { cn } from '@/lib/utils';
import { SalesVisualization } from '@/components/sales/SalesVisualization';

export default function SalesVisualizationPage() {
  const { data: session } = useSession();
  const [isLoading, setIsLoading] = useState(false);
  const [trendData, setTrendData] = useState<Array<{ date: string; orders: number; revenue: number; quotations: number }>>([]);

  const fetchData = useCallback(async () => {
    try {
      setIsLoading(true);
      const res = await fetch('/api/sales/visualization?type=orders_trend&dateRange=365');
      if (res.ok) {
        const json = await res.json();
        setTrendData(Array.isArray(json.data) ? json.data : []);
      }
    } catch (err) {
      console.error('Error fetching sales analytics:', err);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const totalOrders = useMemo(() => trendData.reduce((acc, d) => acc + (d.orders || 0), 0), [trendData]);
  const totalRevenue = useMemo(() => trendData.reduce((acc, d) => acc + (d.revenue || 0), 0), [trendData]);
  const totalQuotations = useMemo(() => trendData.reduce((acc, d) => acc + (d.quotations || 0), 0), [trendData]);
  const conversionRate = totalQuotations > 0 ? ((totalOrders / totalQuotations) * 100).toFixed(1) : '0.0';

  const formatCurrency = (val: number) =>
    new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      maximumFractionDigits: 0,
    }).format(val || 0);

  return (
    <DashboardLayout
      sidebarSections={salesSidebarConfig}
      dashboardTitle="Sales"
      pageName="Sales Analytics"
      breadcrumbs={[
        { label: 'Sales', href: '/sales/summary' },
        { label: 'Analytics & Visualizations' },
      ]}
      userName={session?.user?.name || 'Sales User'}
      userEmail={session?.user?.email || ''}
      userRole={session?.user?.role}
      onSignOut={() => signOut({ callbackUrl: '/auth/sales' })}
      onRefresh={fetchData}
      profilePath="/sales/profile"
    >
      <div className="space-y-8 font-mono min-w-0 max-w-full">
        {/* Header Toolbar (matching UI Kit page header pattern) */}
        <div className="flex flex-col gap-4 border-b border-border pb-6 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0 max-w-2xl">
            <p className={PAGE_EYEBROW_CLASS}>Sales · Analytics &amp; Visualizations</p>
            <h1 className={PAGE_TITLE_CLASS}>Sales Analytics</h1>
            <p className={PAGE_SUBTITLE_CLASS}>
              Order intake velocity, quotation conversion, and revenue realization.
            </p>
          </div>

          <DashboardActionGroup count={2}>
            <Button
              asChild
              variant="outline"
              size="sm"
              className={DASHBOARD_ACTION_BUTTON_CLASS}
            >
              <Link href="/sales/summary">
                <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
                Back to Dashboard
              </Link>
            </Button>
            <Button
              onClick={fetchData}
              variant="outline"
              size="sm"
              className={DASHBOARD_ACTION_BUTTON_CLASS}
            >
              <RefreshCw className={cn("h-3.5 w-3.5 shrink-0", isLoading && "animate-spin")} />
              Refresh
            </Button>
          </DashboardActionGroup>
        </div>

        {/* Canonical Sales Visualization Component */}
        <SalesVisualization />

        {/* 4 Metric Summary Cards */}
        <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
          <Card className="rounded-none border-border bg-card p-6 font-mono">
            <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Total Invoiced Revenue</p>
            <p className="mt-2 text-2xl font-medium tracking-tight text-foreground tabular-nums">
              {formatCurrency(totalRevenue)}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">Realized across posted invoices</p>
          </Card>
          <Card className="rounded-none border-border bg-card p-6 font-mono">
            <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Total Confirmed Orders</p>
            <p className="mt-2 text-2xl font-medium tracking-tight text-foreground tabular-nums">
              {totalOrders.toLocaleString()}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">All confirmed order documents</p>
          </Card>
          <Card className="rounded-none border-border bg-card p-6 font-mono">
            <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Total Quotations Issued</p>
            <p className="mt-2 text-2xl font-medium tracking-tight text-foreground tabular-nums">
              {totalQuotations.toLocaleString()}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">All pipeline proposals</p>
          </Card>
          <Card className="rounded-none border-border bg-card p-6 font-mono">
            <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Quote → Order Conversion</p>
            <p className="mt-2 text-2xl font-medium tracking-tight text-(--positive) tabular-nums">
              {conversionRate}%
            </p>
            <p className="mt-1 text-xs text-muted-foreground">Pipeline closure ratio</p>
          </Card>
        </div>
      </div>
    </DashboardLayout>
  );
}
