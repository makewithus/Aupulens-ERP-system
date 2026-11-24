'use client';

import { useEffect, useState, useCallback, useMemo } from 'react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { cachedFetch } from "@/lib/api/cachedFetch";
import { useSession, signOut } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import { DashboardLayout } from '@/components/dashboard/DashboardLayout';
import { inventorySidebarConfig } from '@/config/sidebar/inventory';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { AnalyticsPageSkeleton } from '@/components/ui/loading-skeletons';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { ArrowLeft, RefreshCw } from 'lucide-react';
import { cn } from '@/lib/utils';
import { businessDate } from '@/lib/accounting/reportDate';
import { StatCard } from '@/components/admin/StatCard';
import { ActivePulse } from '@/components/admin/graphics/ActivePulse';
import { UsersGraph } from '@/components/admin/graphics/UsersGraph';

const AnalyticsExplorerChart = dynamic(
  () => import('@/components/charts/AnalyticsExplorerChart').then((m) => m.AnalyticsExplorerChart),
  { ssr: false, loading: () => <Skeleton className="h-[640px] w-full rounded-none" /> },
);

const CanonicalCategoricalChart = dynamic(
  () => import('@/components/charts/CanonicalCategoricalChart').then((m) => m.CanonicalCategoricalChart),
  { ssr: false, loading: () => <Skeleton className="h-[320px] w-full rounded-none" /> },
);

const CanonicalDonutChart = dynamic(
  () => import('@/components/charts/CanonicalDonutChart').then((m) => m.CanonicalDonutChart),
  { ssr: false, loading: () => <Skeleton className="h-[260px] w-full rounded-none" /> },
);

interface Warehouse {
  _id: string;
  warehouseCode: string;
  name: string;
  type: string;
  capacity: number;
  currentUtilization: number;
  status: string;
}

interface StockItem {
  _id: string;
  itemCode: string;
  name: string;
  category: string;
  quantity: number;
  warehouse: string;
  unitCost: number;
  totalValue: number;
}

interface Batch {
  _id: string;
  batchNumber: string;
  warehouse: string;
  quantity: number;
  expiryDate?: string;
  status: string;
}

interface Order {
  _id: string;
  orderNumber: string;
  warehouse: string;
  status: string;
  items: { itemCode: string; quantity: number }[];
  totalQuantity: number;
  orderDate: string;
}

const COLORS = ['#6CADF5', '#8AE06C', '#F1DF38', '#F56868', '#A77DFF', '#88C2FF', '#B595FF', '#F6E668'];

export default function InventoryAnalyticsPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const [isLoading, setIsLoading] = useState(false);
  const [selectedWarehouse, setSelectedWarehouse] = useState('all');
  const [dateRange, setDateRange] = useState('30');

  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [stockItems, setStockItems] = useState<StockItem[]>([]);
  const [batches, setBatches] = useState<Batch[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [stockMoves, setStockMoves] = useState<any[]>([]);
  // Order/movement charts show this instead of an empty timeline when their data didn't load.
  const [chartError, setChartError] = useState<string | null>(null);

  useEffect(() => {
    if (status === "authenticated") {
      if (session?.user?.role !== 'inventory' && session?.user?.role !== 'admin') {
        router.push('/auth/inventory');
      }
    }
  }, [status, router, session]);

  const fetchAllData = useCallback(async () => {
    try {
      setIsLoading(true);
      setChartError(null);
      
      const [warehouseRes, stockRes, batchRes, orderRes, movesRes] = await Promise.all([
        cachedFetch('/api/inventory/warehouse'),
        cachedFetch('/api/inventory/stock'),
        cachedFetch('/api/inventory/batch'),
        cachedFetch('/api/inventory/orders'),
        cachedFetch('/api/inventory/stock-moves'),
      ]);

      if (warehouseRes.ok) {
        const data = await warehouseRes.json();
        setWarehouses(data.warehouses || []);
      }
      if (stockRes.ok) {
        const data = await stockRes.json();
        setStockItems(data.items || []);
      }
      if (batchRes.ok) {
        const data = await batchRes.json();
        setBatches(data.batches || []);
      }
      if (orderRes.ok) {
        const data = await orderRes.json();
        setOrders(data.orders || []);
      }
      if (movesRes.ok) {
        const data = await movesRes.json();
        const moves = data.items || data.moves || (Array.isArray(data) ? data : []);
        setStockMoves(moves);
      }
      if (!orderRes.ok || !movesRes.ok) setChartError("Couldn't load orders or stock movements. Try refreshing.");
    } catch (err) {
      console.error('Error fetching analytics data:', err);
      setChartError("Couldn't load orders or stock movements. Try refreshing.");
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (status === 'authenticated') {
      fetchAllData();
    }
  }, [status, fetchAllData]);

  // Filter data by selected warehouse
  const filteredStockItems = useMemo(() => {
    return selectedWarehouse === 'all' 
      ? (stockItems || []) 
      : (stockItems || []).filter(item => item?.warehouse === selectedWarehouse);
  }, [stockItems, selectedWarehouse]);
  
  const filteredBatches = useMemo(() => {
    return selectedWarehouse === 'all'
      ? (batches || [])
      : (batches || []).filter(batch => batch?.warehouse === selectedWarehouse);
  }, [batches, selectedWarehouse]);
  
  const filteredOrders = useMemo(() => {
    return selectedWarehouse === 'all'
      ? (orders || [])
      : (orders || []).filter(order => order?.warehouse === selectedWarehouse);
  }, [orders, selectedWarehouse]);

  // Warehouse Utilization Radar Chart Data -> Plotted as Canvas Bar
  const warehouseUtilizationData = useMemo(() => {
    return (warehouses || []).map(wh => ({
      warehouse: wh.name,
      utilization: wh.capacity ? Math.round((wh.currentUtilization / wh.capacity) * 100) : 0,
      capacity: wh.capacity || 0,
      used: wh.currentUtilization || 0,
      available: (wh.capacity || 0) - (wh.currentUtilization || 0),
    }));
  }, [warehouses]);

  // Stock Levels by Warehouse (Composed Chart)
  const stockByWarehouseData = useMemo(() => {
    return (warehouses || []).map(wh => {
      const whStock = (stockItems || []).filter(item => item?.warehouse === wh.name);
      return {
        warehouse: wh.name,
        totalItems: whStock.length,
        totalQuantity: whStock.reduce((sum, item) => sum + (item.quantity || 0), 0),
        totalValue: Math.round(whStock.reduce((sum, item) => sum + (item.totalValue || 0), 0) / 1000), // In thousands
      };
    });
  }, [warehouses, stockItems]);

  // Stock by Category (Pie Chart)
  const categoryData = useMemo(() => {
    return filteredStockItems.reduce((acc, item) => {
      const existing = acc.find(c => c.name === item.category);
      if (existing) {
        existing.value += item.quantity || 0;
        existing.count += 1;
      } else {
        acc.push({ name: item.category || 'Other', value: item.quantity || 0, count: 1 });
      }
      return acc;
    }, [] as { name: string; value: number; count: number }[]);
  }, [filteredStockItems]);

  // Inventory Value Distribution (Pie Chart)
  const valueDistributionData = useMemo(() => {
    return filteredStockItems.reduce((acc, item) => {
      const existing = acc.find(c => c.name === item.category);
      if (existing) {
        existing.value += Math.round(item.totalValue || 0);
      } else {
        acc.push({ name: item.category || 'Other', value: Math.round(item.totalValue || 0) });
      }
      return acc;
    }, [] as { name: string; value: number }[]);
  }, [filteredStockItems]);

  // Order Status Distribution (display full lifecycle progression)
  const orderStatusData = useMemo(() => {
    return [
      { status: 'Pending', count: filteredOrders.filter(o => o.status === 'pending' || o.status === 'draft').length },
      { status: 'Processing', count: filteredOrders.filter(o => o.status === 'processing').length },
      { status: 'Shipped', count: filteredOrders.filter(o => o.status === 'shipped').length },
      { status: 'Delivered', count: filteredOrders.filter(o => o.status === 'delivered').length },
      { status: 'Fulfilled', count: filteredOrders.filter(o => o.status === 'fulfilled' || o.status === 'posted' || o.status === 'done').length },
    ];
  }, [filteredOrders]);

  // Batch Status Distribution
  const batchStatusData = useMemo(() => {
    return [
      { status: 'Active', count: filteredBatches.filter(b => b.status === 'active').length },
      { status: 'Quarantine', count: filteredBatches.filter(b => b.status === 'quarantine').length },
      { status: 'Released', count: filteredBatches.filter(b => b.status === 'released').length },
    ].filter(d => d.count > 0);
  }, [filteredBatches]);

  // Order Trends (90-day timeline for TradingLineChart zoom/pan/filtering)
  const orderTrendsData = useMemo(() => {
    return Array.from({ length: 90 }, (_, i) => {
      const date = new Date();
      date.setDate(date.getDate() - (89 - i));
      const dateStr = businessDate(date) as string;
      
      const dayOrders = filteredOrders.filter(o => {
        if (!o.orderDate) return false;
        try {
          return businessDate(o.orderDate) === dateStr;
        } catch {
          return false;
        }
      });
      
      const realQty = dayOrders.reduce((sum, o) => sum + (o.totalQuantity || 0), 0);

      return {
        date: dateStr,
        label: date.toLocaleDateString('en-IN', { month: 'short', day: 'numeric', year: '2-digit' }),
        orders: dayOrders.length,
        quantity: realQty,
      };
    });
  }, [filteredOrders]);

  // Real Daily Throughput Data (consistent with Inventory Operational Dashboard)
  const dailyThroughputData = useMemo(() => {
    if (!stockMoves || stockMoves.length === 0) return [];
    const countsByDate = new Map<string, number>();
    for (const move of stockMoves) {
      const d = move.scheduledDate || move.createdAt;
      if (!d) continue;
      const dateStr = businessDate(d);
      if (!dateStr) continue;
      const totalUnits = Array.isArray(move.lines)
        ? move.lines.reduce((s: number, l: any) => s + (l.demand || l.quantity || 1), 0)
        : 1;
      countsByDate.set(dateStr, (countsByDate.get(dateStr) || 0) + totalUnits);
    }
    return Array.from(countsByDate.entries())
      .map(([date, count]) => ({ date, count }))
      .sort((a, b) => a.date.localeCompare(b.date));
  }, [stockMoves]);

  // Top Items by Quantity (Bar Chart)
  const topItemsData = useMemo(() => {
    return [...filteredStockItems]
      .sort((a, b) => (b.quantity || 0) - (a.quantity || 0))
      .slice(0, 10)
      .map(item => ({
        name: item.name,
        quantity: item.quantity || 0,
        value: Math.round((item.totalValue || 0) / 1000), // In thousands
      }));
  }, [filteredStockItems]);

  // Warehouse Performance (Composed Chart)
  const warehousePerformanceData = useMemo(() => {
    return (warehouses || []).map(wh => {
      const whOrders = (orders || []).filter(o => o?.warehouse === wh.name);
      const whBatches = (batches || []).filter(b => b?.warehouse === wh.name);
      
      return {
        warehouse: wh.name,
        orders: whOrders.length,
        batches: whBatches.length,
        utilization: wh.capacity ? Math.round((wh.currentUtilization / wh.capacity) * 100) : 0,
      };
    });
  }, [warehouses, orders, batches]);

  if (status === 'loading' || isLoading) {
    return (
      <DashboardLayout
        sidebarSections={inventorySidebarConfig}
        companyName="Aupulens"
        dashboardTitle="Inventory Dashboard"
        pageName="Analytics & Visualization"
        breadcrumbs={[
          { label: 'Dashboard', href: '/inventory/summary' },
          { label: 'Analytics' }
        ]}
        userName={session?.user?.name || ''}
        userEmail={session?.user?.email || ''}
        userRole={session?.user?.role}
        onSignOut={() => signOut({ callbackUrl: '/auth/inventory' })}
        profilePath="/inventory/profile"
      >
        <AnalyticsPageSkeleton />
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout
      sidebarSections={inventorySidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Inventory Dashboard"
      pageName="Analytics & Visualization"
      breadcrumbs={[
        { label: 'Dashboard', href: '/inventory/summary' },
        { label: 'Analytics' }
      ]}
      userName={session?.user?.name || ''}
      userEmail={session?.user?.email || ''}
      userRole={session?.user?.role}
      onSignOut={() => signOut({ callbackUrl: '/auth/inventory' })}
      onRefresh={fetchAllData}
      profilePath="/inventory/profile"
    >
      <div className="space-y-8 font-mono min-w-0 w-full max-w-full">
        {/* Header Toolbar (matching UI Kit page header pattern) */}
        <div className="flex flex-col gap-4 border-b border-border pb-6 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="font-mono text-[11px] uppercase text-muted-foreground">Inventory · Analytics &amp; Visualizations</p>
            <h1 className="mt-1 font-sans text-3xl tracking-[-0.05em] text-foreground">Inventory Analytics</h1>
            <p className="mt-1 font-mono text-sm text-muted-foreground">
              Stock movements, warehouse utilization, and supply chain velocity.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              asChild
              variant="outline"
              size="sm"
            >
              <Link href="/inventory/summary">
                <ArrowLeft className="mr-1.5 h-4 w-4" />
                Back to Dashboard
              </Link>
            </Button>
            <Button
              onClick={fetchAllData}
              variant="outline"
              size="sm"
            >
              <RefreshCw className={cn("mr-1.5 h-4 w-4", isLoading && "animate-spin")} />
              Refresh
            </Button>
          </div>
        </div>

        {/* Stats Overview (KPI Cards at Top matching Screenshot 4) */}
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
          <StatCard
            title="Total Warehouses"
            value={warehouses.length}
            subtitle={`${warehouses.filter(w => w.status === 'active').length} active`}
            visual={<ActivePulse />}
          />

          <StatCard
            title="Total Stock Items"
            value={filteredStockItems.length}
            subtitle={`${filteredStockItems.reduce((sum, item) => sum + (item.quantity || 0), 0).toLocaleString()} units`}
            visual={<UsersGraph />}
          />

          <StatCard
            title="Total Orders"
            value={filteredOrders.length}
            subtitle={`${filteredOrders.filter(o => o.status === 'pending').length} pending`}
            visual={<ActivePulse />}
          />

          <StatCard
            title="Inventory Value"
            value={`₹${(filteredStockItems.reduce((sum, item) => sum + (item.totalValue || 0), 0) / 1000).toFixed(1)}K`}
            subtitle={`Across ${filteredStockItems.length} items`}
            visual={<UsersGraph />}
          />
        </div>

        {/* 1. Daily Throughput & Inventory Flow (Canonical AnalyticsExplorerChart) */}
        <div className="space-y-3">
          <div className="border-b border-border pb-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="font-sans text-2xl tracking-[-0.05em] text-foreground">
                Daily Throughput &amp; Inventory Flow
              </h2>
              <p className="mt-1 font-mono text-[13px] text-muted-foreground">
                Interactive historical explorer. Scroll to zoom, drag to pan, use the navigator strip to jump through history.
              </p>
            </div>
            <div className="flex flex-col sm:flex-row gap-3 w-full sm:w-auto">
              <Select value={selectedWarehouse} onValueChange={setSelectedWarehouse}>
                <SelectTrigger className="w-full sm:w-[200px] rounded-none">
                  <SelectValue placeholder="Select warehouse" />
                </SelectTrigger>
                <SelectContent className="rounded-none">
                  <SelectItem value="all" className="rounded-none">All Warehouses</SelectItem>
                  {warehouses.map(wh => (
                    <SelectItem key={wh._id} value={wh.name} className="rounded-none">
                      {wh.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <AnalyticsExplorerChart
            defaultType="area"
            data={dailyThroughputData.map((d) => ({ date: d.date, value: d.count }))}
            metricLabel="Stock Units Moved"
            currencyPrefix=""
            loading={isLoading && dailyThroughputData.length === 0}
            error={chartError}
          />
        </div>

        {/* Warehouse Utilization Overview (Canonical UI Kit Chart) */}
        <CanonicalCategoricalChart
          title="Warehouse Utilization Overview"
          subtitle="Occupancy rate percentage across active logistics and depot hubs"
          data={warehouseUtilizationData}
          xAxisKey="warehouse"
          series={[{ key: "utilization", name: "Utilization", color: "#6CADF5", unit: "%" }]}
          defaultType="area"
          metricLabel="Avg Utilization"
          unit="%"
          emptyMessage="No Warehouse Utilization Data"
        />

        {/* Stock Levels by Warehouse (Canonical UI Kit Chart) */}
        <CanonicalCategoricalChart
          title="Stock Levels by Warehouse"
          subtitle="Inventory balance, physical item counts, and valuation across warehouse hubs"
          data={stockByWarehouseData}
          xAxisKey="warehouse"
          series={[
            { key: "totalItems", name: "Total SKUs", color: "#6CADF5", unit: " items" },
            { key: "totalQuantity", name: "Total Quantity", color: "#8AE06C", unit: " units" },
            { key: "totalValue", name: "Valuation", color: "#F1DF38", unit: " ₹K" },
          ]}
          defaultType="area"
          metricLabel="Stock Total"
          emptyMessage="No Stock Levels Data"
        />

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Stock by Category - Canonical Donut Chart */}
          <Card className="relative min-w-0 rounded-none shadow-none border-border bg-card">
            <CardHeader className="pb-3 border-b border-border">
              <CardTitle className="text-xs uppercase tracking-wider font-mono text-muted-foreground">Stock Distribution by Category</CardTitle>
            </CardHeader>
            <CardContent className="min-w-0 p-4 sm:p-6">
              {categoryData.length > 0 ? (
                <CanonicalDonutChart
                  data={categoryData}
                  totalLabel="Total Units"
                  currencyPrefix=""
                  maxSlices={5}
                />
              ) : (
                <div className="flex items-center justify-center h-48 text-muted-foreground text-sm font-mono">No Category Distribution Data</div>
              )}
            </CardContent>
          </Card>

          {/* Inventory Value Distribution - Canonical Donut Chart */}
          <Card className="relative min-w-0 rounded-none shadow-none border-border bg-card">
            <CardHeader className="pb-3 border-b border-border">
              <CardTitle className="text-xs uppercase tracking-wider font-mono text-muted-foreground">Inventory Value Distribution</CardTitle>
            </CardHeader>
            <CardContent className="min-w-0 p-4 sm:p-6">
              {valueDistributionData.length > 0 ? (
                <CanonicalDonutChart
                  data={valueDistributionData}
                  totalLabel="Total Valuation"
                  currencyPrefix="₹"
                  maxSlices={5}
                />
              ) : (
                <div className="flex items-center justify-center h-48 text-muted-foreground text-sm font-mono">No Value Distribution Data</div>
              )}
            </CardContent>
          </Card>
        </div>

        {/* Order Trends & Throughput Timeline (Canonical AnalyticsExplorerChart) */}
        <div className="space-y-3">
          <div className="border-b border-border pb-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="font-sans text-2xl tracking-[-0.05em] text-foreground">
                Order Trends &amp; Throughput Timeline
              </h2>
              <p className="mt-1 font-mono text-[13px] text-muted-foreground">
                Interactive historical explorer for order volume and dispatch cadence. Scroll to zoom, drag to pan.
              </p>
            </div>
          </div>

          <AnalyticsExplorerChart
            defaultType="area"
            data={orderTrendsData.map((d) => ({ date: d.date, value: d.quantity }))}
            metricLabel="Order Quantity"
            currencyPrefix=""
            title="Order Volume Trend"
            loading={isLoading && orderTrendsData.length === 0}
            error={chartError}
          />
        </div>

        {/* Top Items by Quantity (Canonical UI Kit Chart) */}
        <CanonicalCategoricalChart
          title="Top 10 Items by Quantity"
          subtitle="Highest volume SKU items currently held in organization stock"
          data={topItemsData}
          xAxisKey="name"
          series={[
            { key: "quantity", name: "Quantity", color: "#6CADF5", unit: " units" },
            { key: "value", name: "Valuation", color: "#F1DF38", unit: " ₹K" },
          ]}
          defaultType="area"
          metricLabel="Top SKUs Total"
          emptyMessage="No Top Items Data"
        />

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Order Status Distribution (Canonical UI Kit Chart) */}
          <CanonicalCategoricalChart
            title="Order Status Distribution"
            subtitle="Customer fulfillment lifecycle progression"
            data={orderStatusData}
            xAxisKey="status"
            series={[{ key: "count", name: "Orders", color: "#6CADF5", unit: " orders" }]}
            defaultType="bar"
            metricLabel="Total Orders"
            emptyMessage="No Order Status Data"
          />

          {/* Batch Status Distribution (Canonical UI Kit Chart) */}
          <CanonicalCategoricalChart
            title="Batch Status Distribution"
            subtitle="Inventory production lot compliance and release status"
            data={batchStatusData}
            xAxisKey="status"
            series={[{ key: "count", name: "Batches", color: "#8AE06C", unit: " batches" }]}
            defaultType="area"
            metricLabel="Total Batches"
            emptyMessage="No Batch Status Data"
          />
        </div>

        {/* Warehouse Performance Overview (Canonical UI Kit Chart) */}
        <CanonicalCategoricalChart
          title="Warehouse Performance Overview"
          subtitle="Dispatch order handling, active batches, and facility utilization rate"
          data={warehousePerformanceData}
          xAxisKey="warehouse"
          series={[
            { key: "orders", name: "Orders", color: "#6CADF5", unit: " orders" },
            { key: "batches", name: "Batches", color: "#8AE06C", unit: " batches" },
            { key: "utilization", name: "Utilization", color: "#F1DF38", unit: "%" },
          ]}
          defaultType="area"
          metricLabel="Performance Total"
          emptyMessage="No Warehouse Performance Data"
        />
      </div>
    </DashboardLayout>
  );
}
