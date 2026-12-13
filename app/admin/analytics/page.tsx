'use client';

import { useEffect, useState, useCallback, useMemo } from 'react';
import dynamic from 'next/dynamic';
import { motion } from 'framer-motion';
import { useSession, signOut } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { DashboardLayout } from '@/components/dashboard/DashboardLayout';
import { adminSidebarConfig } from '@/config/sidebar/admin';
import { ArrowLeft, RefreshCw } from 'lucide-react';
import { useThemeStore } from '@/store/themeStore';
import { AnalyticsPageSkeleton } from '@/components/ui/loading-skeletons';
import { Button } from '@/components/ui/button';
import { DashboardActionGroup, DASHBOARD_ACTION_BUTTON_CLASS, PAGE_EYEBROW_CLASS, PAGE_SUBTITLE_CLASS, PAGE_TITLE_CLASS } from '@/components/dashboard/DashboardActionGroup';
import { Card } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import {
  buildAdminFinanceChartData,
  buildAdminSalesChartData,
} from '@/lib/admin/analyticsTransform';

const RevenueOverview = dynamic(
  () => import('@/components/finance/charts/FinanceCharts').then((m) => m.RevenueOverview),
  { ssr: false, loading: () => <Skeleton className="h-[480px] w-full rounded-none" /> },
);
const AnalyticsExplorerChart = dynamic(
  () => import('@/components/charts/AnalyticsExplorerChart').then((m) => m.AnalyticsExplorerChart),
  { ssr: false, loading: () => <Skeleton className="h-[640px] w-full rounded-none" /> },
);

type Tab = 'overview' | 'finance' | 'sales' | 'inventory' | 'manufacturing';

interface ChartDataPoint {
  time: string;
  revenue?: number;
  orders?: number;
  expenses?: number;
  profit?: number;
  level?: number;
  stockLevel?: number;
  production?: number;
  shipments?: number;
}

// The field each tab's chart plots; it must match that tab's labels[0] in getMetrics.
const TAB_VALUE_KEY: Record<Tab, keyof Omit<ChartDataPoint, 'time'>> = {
  overview: 'revenue',
  finance: 'revenue',
  sales: 'orders',
  inventory: 'level',
  manufacturing: 'production',
};

interface AnalyticsData {
  finance: {
    totalRevenue: number;
    totalExpenses: number;
    netProfit: number;
    chartData: ChartDataPoint[];
  };
  sales: {
    totalOrders: number;
    totalRevenue: number;
    avgOrderValue: number;
    chartData: ChartDataPoint[];
  };
  inventory: {
    totalItems: number;
    lowStock: number;
    outOfStock: number;
    chartData: ChartDataPoint[];
  };
  manufacturing: {
    totalProduction: number;
    totalShipments: number;
    activeClearances: number;
    chartData: ChartDataPoint[];
  };
}

export default function AdminAnalytics() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const theme = useThemeStore((state) => state.theme);
  const isDark = theme !== 'light';
  const [activeTab, setActiveTab] = useState<Tab>('overview');
  const [isLoading, setIsLoading] = useState(true);
  const [analyticsData, setAnalyticsData] = useState<AnalyticsData | null>(null);
  // Tabs whose chart endpoint failed: the chart shows an error instead of an empty "no data" state.
  const [failedCharts, setFailedCharts] = useState<Partial<Record<Tab, boolean>>>({});
  
  // Filter states
  const [dateRange, setDateRange] = useState('last-30-days');
  const [source, setSource] = useState('all-categories');
  const [destination, setDestination] = useState('all-resources');
  const [showBy, setShowBy] = useState('department');
  const [interval, setInterval] = useState('day');
  const [chartMode, setChartMode] = useState<'bar' | 'area'>('bar');

  const fetchAnalyticsData = useCallback(async () => {
    try {
      setIsLoading(true);
      
      // Fetch summary data for metrics (finance figures come from the metrics layer, CH-07 / F22)
      const [salesSummaryRes, inventorySummaryRes] = await Promise.all([
        fetch('/api/sales/summary').catch(() => null),
        fetch('/api/inventory/summary').catch(() => null),
      ]);

      const salesSummary = salesSummaryRes && salesSummaryRes.ok ? await salesSummaryRes.json() : null;
      const inventorySummary = inventorySummaryRes && inventorySummaryRes.ok ? await inventorySummaryRes.json() : null;

      // Fetch analytics data for charts (time-series data)
      const [financeAnalyticsRes, salesAnalyticsRes, inventoryAnalyticsRes, manufacturingAnalyticsRes] = await Promise.all([
        fetch('/api/finance/analytics').catch(() => null),
        fetch('/api/sales/analytics').catch(() => null),
        fetch('/api/inventory/analytics').catch(() => null),
        fetch('/api/manufacturing/analytics').catch(() => null),
      ]);

      const financeAnalytics = financeAnalyticsRes && financeAnalyticsRes.ok ? await financeAnalyticsRes.json() : null;
      const salesAnalytics = salesAnalyticsRes && salesAnalyticsRes.ok ? await salesAnalyticsRes.json() : null;
      const inventoryAnalytics = inventoryAnalyticsRes && inventoryAnalyticsRes.ok ? await inventoryAnalyticsRes.json() : null;
      const manufacturingAnalytics = manufacturingAnalyticsRes && manufacturingAnalyticsRes.ok ? await manufacturingAnalyticsRes.json() : null;
      setFailedCharts({
        overview: !financeAnalytics,
        finance: !financeAnalytics,
        sales: !salesAnalytics,
        inventory: !inventoryAnalytics,
        manufacturing: !manufacturingAnalytics,
      });

      // Transform finance data for charts - match strictly by period/month key (explicit 0s for missing months)
      const financeChartData: ChartDataPoint[] = buildAdminFinanceChartData(
        financeAnalytics?.revenue ?? [],
        financeAnalytics?.expenses ?? [],
      );

      // Transform sales data for charts - match strictly by period/month key (explicit 0s for missing months)
      const salesChartData: ChartDataPoint[] = buildAdminSalesChartData(
        salesAnalytics?.orders ?? [],
        salesAnalytics?.revenue ?? [],
      );

      // Transform inventory data for charts - Real API data only
      let inventoryChartData: ChartDataPoint[] = [];
      if (inventoryAnalytics?.stockLevels && inventoryAnalytics.stockLevels.length > 0) {
        inventoryChartData = inventoryAnalytics.stockLevels.map((stock: any) => ({
          time: stock.period ?? stock.month,
          level: stock.level,
          stockLevel: stock.level,
        }));
      }

      // Transform manufacturing data - Real API data only
      let manufacturingChartData: ChartDataPoint[] = [];
      if (Array.isArray(manufacturingAnalytics?.shipments)) {
        // The route returns `shipments` with an IST `period` (A-09); it has no cost series.
        manufacturingChartData = manufacturingAnalytics.shipments.map((item: any) => ({
          time: item.period ?? item.month,
          production: item.count,
          shipments: item.count,
        }));
      }

      // Calculate totals with authentic tenant data
      const totalFinanceRevenue = financeChartData.reduce((sum, item) => sum + (item.revenue || 0), 0);
      const totalFinanceExpenses = financeChartData.reduce((sum, item) => sum + (item.expenses || 0), 0);
      const totalSalesOrders = salesChartData.reduce((sum, item) => sum + (item.orders || 0), 0);
      const totalSalesRevenue = salesChartData.reduce((sum, item) => sum + (item.revenue || 0), 0);

      // Process and structure the data strictly with authentic tenant values
      setAnalyticsData({
        finance: {
          totalRevenue: totalFinanceRevenue,
          totalExpenses: totalFinanceExpenses,
          netProfit: totalFinanceRevenue - totalFinanceExpenses,
          chartData: financeChartData,
        },
        sales: {
          totalOrders: salesSummary?.totalOrders || totalSalesOrders || 0,
          totalRevenue: salesSummary?.totalRevenue || totalSalesRevenue || 0,
          avgOrderValue: salesSummary?.totalRevenue && salesSummary?.totalOrders
            ? Math.round(salesSummary.totalRevenue / salesSummary.totalOrders)
            : totalSalesOrders > 0 ? Math.round(totalSalesRevenue / totalSalesOrders) : 0,
          chartData: salesChartData,
        },
        inventory: {
          totalItems: inventorySummary?.summary?.totalItems?.current || (inventoryChartData.length > 0 ? inventoryChartData[inventoryChartData.length - 1]?.stockLevel : 0) || 0,
          lowStock: inventorySummary?.summary?.lowStock?.current || 0,
          outOfStock: 0,
          chartData: inventoryChartData,
        },
        manufacturing: {
          totalProduction: manufacturingChartData.reduce((sum, item) => sum + (item.production || 0), 0) || 0,
          totalShipments: manufacturingChartData.reduce((sum, item) => sum + (item.shipments || 0), 0) || 0,
          activeClearances: 0,
          chartData: manufacturingChartData,
        },
      });

      setIsLoading(false);
    } catch (error) {
      console.error('Error fetching analytics data:', error);
      setFailedCharts({ overview: true, finance: true, sales: true, inventory: true, manufacturing: true });
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (status === 'unauthenticated') {
      router.push('/auth/admin');
    } else if (status === 'authenticated' && session?.user?.role !== 'admin') {
      router.push('/auth/admin');
    } else if (status === 'authenticated') {
      const timeoutId = window.setTimeout(() => {
        void fetchAnalyticsData();
      }, 0);
      return () => window.clearTimeout(timeoutId);
    }
  }, [status, session, router, fetchAnalyticsData]);

  const tabs = [
    { id: 'overview' as Tab, name: 'Overview' },
    { id: 'finance' as Tab, name: 'Finance' },
    { id: 'sales' as Tab, name: 'Sales' },
    { id: 'inventory' as Tab, name: 'Inventory' },
    { id: 'manufacturing' as Tab, name: 'Manufacturing' },
  ];

  const getChartData = (): ChartDataPoint[] => {
    if (!analyticsData) return [];
    
    switch (activeTab) {
      case 'finance':
        return analyticsData.finance.chartData;
      case 'sales':
        return analyticsData.sales.chartData;
      case 'inventory':
        return analyticsData.inventory.chartData;
      case 'manufacturing':
        return analyticsData.manufacturing.chartData;
      case 'overview':
      default:
        return analyticsData.finance.chartData;
    }
  };

  const explorerData = useMemo(() => {
    const points = getChartData();
    if (!points || points.length === 0) return [];
    const key = TAB_VALUE_KEY[activeTab];
    return points.map((p) => {
      const dateStr = p.time.length === 7 ? `${p.time}-01` : p.time;
      if (activeTab === 'finance' || activeTab === 'overview') {
        return {
          date: dateStr,
          value: Number(p[key]) || 0,
          revenue: Number(p.revenue) || 0,
          expenses: Number(p.expenses) || 0,
        };
      }
      return {
        date: dateStr,
        value: Number(p[key]) || 0,
      };
    });
  }, [activeTab, analyticsData]);

  const getMetrics = () => {
    if (!analyticsData) return { primary: 0, secondary: 0, tertiary: 0 };
    
    switch (activeTab) {
      case 'finance':
        return {
          primary: analyticsData.finance.totalRevenue,
          secondary: analyticsData.finance.totalExpenses,
          tertiary: analyticsData.finance.netProfit,
          labels: ['Revenue', 'Expenses', 'Net Profit']
        };
      case 'sales':
        return {
          primary: analyticsData.sales.totalOrders,
          secondary: analyticsData.sales.totalRevenue,
          tertiary: analyticsData.sales.avgOrderValue,
          labels: ['Total Orders', 'Total Revenue', 'Avg Order Value']
        };
      case 'inventory':
        return {
          primary: analyticsData.inventory.totalItems,
          secondary: analyticsData.inventory.lowStock,
          tertiary: analyticsData.inventory.outOfStock,
          labels: ['Total Items', 'Low Stock', 'Out of Stock']
        };
      case 'manufacturing':
        return {
          primary: analyticsData.manufacturing.totalProduction,
          secondary: analyticsData.manufacturing.totalShipments,
          tertiary: analyticsData.manufacturing.activeClearances,
          labels: ['Production', 'Shipments', 'Active Clearances']
        };
      case 'overview':
      default:
        // Revenue is in RevenueOverview (fin.revenue, same metric as Finance home).
        return {
          primary: analyticsData.sales.totalOrders,
          secondary: analyticsData.inventory.totalItems,
          tertiary: analyticsData.inventory.lowStock,
          labels: ['Total Orders', 'Total Items', 'Low Stock']
        };
    }
  };

  const formatValue = (value: number, isRevenue: boolean = false) => {
    if (isRevenue) {
      if (value >= 1000000) return `₹${(value / 1000000).toFixed(1)}M`;
      if (value >= 1000) return `₹${(value / 1000).toFixed(0)}K`;
      return `₹${value}`;
    }
    return value.toLocaleString('en-IN');
  };

  if (status === 'loading') {
    return (
      <DashboardLayout
        sidebarSections={adminSidebarConfig}
        companyName="Aupulens"
        dashboardTitle="Admin Dashboard"
        pageName="Analytics"
        userName="Admin"
        userEmail=""
        userRole="admin"
        onSignOut={() => signOut({ callbackUrl: '/auth/admin' })}
        profilePath="/admin/profile"
      >
        <AnalyticsPageSkeleton />
      </DashboardLayout>
    );
  }

  if (isLoading && !analyticsData) {
    return (
      <DashboardLayout
        sidebarSections={adminSidebarConfig}
        companyName="Aupulens"
        dashboardTitle="Admin Dashboard"
        pageName="Analytics"
        userName={session?.user?.name || 'Admin'}
        userEmail={session?.user?.email}
        userRole={session?.user?.role}
        onSignOut={() => signOut({ callbackUrl: '/auth/admin' })}
        profilePath="/admin/profile"
      >
        <AnalyticsPageSkeleton />
      </DashboardLayout>
    );
  }

  if (!analyticsData) {
    return (
      <DashboardLayout
        sidebarSections={adminSidebarConfig}
        companyName="Aupulens"
        dashboardTitle="Admin Dashboard"
        pageName="Analytics"
        userName={session?.user?.name || 'Admin'}
        userEmail={session?.user?.email}
        userRole={session?.user?.role}
        onSignOut={() => signOut({ callbackUrl: '/auth/admin' })}
        profilePath="/admin/profile"
      >
        <div className="flex items-center justify-center min-h-[400px]">
          <div className="text-center">
            <p className="text-muted-foreground text-lg">Failed to load analytics data</p>
            <Button onClick={fetchAnalyticsData} className="mt-4">
              Retry
            </Button>
          </div>
        </div>
      </DashboardLayout>
    );
  }

  const chartData = getChartData();
  const metrics = getMetrics();

  return (
    <DashboardLayout
      sidebarSections={adminSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Admin Dashboard"
      pageName="Charts & Analytics"
      breadcrumbs={[
        { label: 'Dashboard', href: '/admin/dashboard' },
        { label: 'Analytics' }
      ]}
      userName={session?.user?.name || ''}
      userEmail={session?.user?.email || ''}
      userRole={session?.user?.role}
      onSignOut={() => signOut({ callbackUrl: '/auth/admin' })}
      onRefresh={fetchAnalyticsData}
      profilePath="/admin/profile"
    >
      <div className="space-y-8 font-mono min-w-0 max-w-full">
        {/* Header Toolbar (matching UI Kit page header pattern) */}
        <div className="flex flex-col gap-4 border-b border-border pb-6 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0 max-w-2xl">
            <p className={PAGE_EYEBROW_CLASS}>Admin · System Telemetry &amp; Analytics</p>
            <h1 className={PAGE_TITLE_CLASS}>System Analytics</h1>
            <p className={PAGE_SUBTITLE_CLASS}>
              Cross-departmental telemetry, ledger run-rate, and resource throughput.
            </p>
          </div>

          <DashboardActionGroup count={2}>
            <Button
              asChild
              variant="outline"
              size="sm"
              className={DASHBOARD_ACTION_BUTTON_CLASS}
            >
              <Link href="/admin/dashboard">
                <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
                Back to Dashboard
              </Link>
            </Button>
            <Button
              onClick={fetchAnalyticsData}
              variant="outline"
              size="sm"
              className={DASHBOARD_ACTION_BUTTON_CLASS}
            >
              <RefreshCw className={cn("h-3.5 w-3.5 shrink-0", isLoading && "animate-spin")} />
              Refresh
            </Button>
          </DashboardActionGroup>
        </div>

        {/* Department Tabs */}
        <div className="flex gap-8 border-b border-border">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={`pb-3 font-mono text-[11px] uppercase tracking-wider transition-colors relative cursor-pointer ${
                activeTab === tab.id
                  ? 'text-foreground font-medium'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {tab.name}
              {activeTab === tab.id && (
                <motion.span
                  layoutId="admin-analytics-active-tab"
                  className="absolute inset-x-0 bottom-0 h-[2px] bg-primary"
                  transition={{
                    type: "spring",
                    stiffness: 450,
                    damping: 36,
                    mass: 0.7,
                  }}
                />
              )}
            </button>
          ))}
        </div>

        {/* Historical Explorer (canonical AnalyticsExplorerChart) */}
        <div className="space-y-3">
          <div className="border-b border-border pb-3">
            <h2 className="font-sans text-2xl tracking-[-0.05em] text-foreground">
              {activeTab === 'overview' ? 'Cross-System Operational Velocity' :
               activeTab === 'finance' ? 'Consolidated Run-Rate & Cash Velocity' :
               activeTab === 'sales' ? 'Order Intake & Revenue Conversion' :
               activeTab === 'inventory' ? 'Stock Movement & Replenishment Velocity' :
               'Production & Logistics Throughput'}
            </h2>
            <p className="mt-1 font-mono text-[13px] text-muted-foreground">
              Interactive historical explorer. Scroll to zoom, drag to pan, use the navigator strip to jump through history.
            </p>
          </div>

          {activeTab === 'overview' ? <RevenueOverview /> : <AnalyticsExplorerChart
            key={activeTab}
            defaultType="area"
            data={explorerData}
            series={
              activeTab === 'finance'
                ? [
                    { key: 'revenue', name: 'Revenue', color: '#8AE06C' },
                    { key: 'expenses', name: 'Expenses', color: '#F56868' },
                  ]
                : undefined
            }
            primaryMetricKey={activeTab === 'finance' ? 'revenue' : undefined}
            metricLabel={metrics.labels[0]}
            currencyPrefix={activeTab === 'finance' ? '₹' : ''}
            loading={isLoading && !analyticsData}
            error={failedCharts[activeTab] ? `Couldn't load ${activeTab} analytics. Try refreshing.` : null}
          />}
        </div>

        {/* 3 Metric Summary Cards */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <Card className="rounded-none border-border bg-card p-6 font-mono">
            <p className="text-[11px] uppercase tracking-wider text-muted-foreground">{metrics.labels[0]}</p>
            <p className="mt-2 text-2xl font-medium tracking-tight text-foreground tabular-nums">
              {formatValue(metrics.primary, activeTab === 'finance')}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {activeTab === 'finance'
                ? 'Total recognized revenue'
                : activeTab === 'sales'
                ? 'Confirmed sales orders'
                : activeTab === 'inventory'
                ? 'Tracked SKUs in catalog'
                : activeTab === 'manufacturing'
                ? 'Production orders recorded'
                : 'Confirmed sales orders'}
            </p>
          </Card>
          <Card className="rounded-none border-border bg-card p-6 font-mono">
            <p className="text-[11px] uppercase tracking-wider text-muted-foreground">{metrics.labels[1]}</p>
            <p className="mt-2 text-2xl font-medium tracking-tight text-foreground tabular-nums">
              {formatValue(metrics.secondary, activeTab === 'finance' && metrics.labels[1] === 'Total Revenue')}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {activeTab === 'finance'
                ? 'Total operating & COGS expenses'
                : activeTab === 'sales'
                ? 'Total recognized sales revenue'
                : activeTab === 'inventory'
                ? 'Items below reorder level'
                : activeTab === 'manufacturing'
                ? 'Active logistics shipments'
                : 'Tracked SKUs in catalog'}
            </p>
          </Card>
          <Card className="rounded-none border-border bg-card p-6 font-mono">
            <p className="text-[11px] uppercase tracking-wider text-muted-foreground">{metrics.labels[2]}</p>
            <p className="mt-2 text-2xl font-medium tracking-tight text-foreground tabular-nums">
              {formatValue(metrics.tertiary, activeTab === 'finance' || (activeTab === 'sales' && metrics.labels[2] === 'Avg Order Value'))}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {activeTab === 'finance'
                ? 'Revenue minus total expenses'
                : activeTab === 'sales'
                ? 'Average order value'
                : activeTab === 'inventory'
                ? 'Items with zero stock on hand'
                : activeTab === 'manufacturing'
                ? 'Active customs clearances'
                : 'Items below reorder level'}
            </p>
          </Card>
        </div>
      </div>
    </DashboardLayout>
  );
}
