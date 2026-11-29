"use client";

import { useEffect, useState, useMemo } from "react";
import dynamic from "next/dynamic";
import { useSession, signOut } from "next-auth/react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { inventorySidebarConfig } from "@/config/sidebar/inventory";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { DashboardActionGroup, DASHBOARD_ACTION_BUTTON_CLASS, PAGE_EYEBROW_CLASS, PAGE_SUBTITLE_CLASS, PAGE_TITLE_CLASS, SECTION_TITLE_CLASS } from "@/components/dashboard/DashboardActionGroup";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableHeader,
  TableBody,
  TableHead,
  TableRow,
  TableCell,
} from "@/components/ui/table";
import {
  Package,
  Warehouse,
  AlertTriangle,
  Truck,
  Plus,
  ArrowLeftRight,
  Boxes,
} from "lucide-react";
import { buildStockMoveThroughput, STOCK_MOVE_THROUGHPUT_SERIES } from "@/lib/inventory/stockMoveThroughput";
import { buildInventoryCategoryDonuts } from "@/lib/inventory/categoryDonut";
import { computeSkuStockRate, selectInventoryStockItems } from "@/lib/inventory/stockFallback";
import { CanonicalDonutChart } from "@/components/charts/CanonicalDonutChart";
import { useThemeStore } from "@/store/themeStore";
import { BRAND_ACCENT_PALETTE } from "@/lib/constants/brandColors";
import { StatCard } from "@/components/admin/StatCard";
import { StatsRowSkeleton } from "@/components/ui/loading-skeletons";
import { cachedFetch } from "@/lib/api/cachedFetch";

const AnalyticsExplorerChart = dynamic(
  () => import("@/components/charts/AnalyticsExplorerChart").then((m) => m.AnalyticsExplorerChart),
  { ssr: false, loading: () => <Skeleton className="h-[420px] w-full rounded-none" /> },
);

export default function InventoryDashboardPage() {
  const { data: session } = useSession();
  const router = useRouter();
  const { theme } = useThemeStore();
  const isDark = theme !== "light";

  const [isLoading, setIsLoading] = useState(true);

  // Live Module Parameters for Inventory
  const [stats, setStats] = useState<{
    totalValuation: number;
    valuationChange: number;
    activeSKUs: number;
    skuStockRate: number | null;
    warehouseCapacity: number;
    lowStockCount: number;
    outOfStockCount: number;
    stockTurnoverRatio: number;
    inboundToday: number;
    outboundToday: number;
  }>({
    totalValuation: 0,
    valuationChange: 0,
    activeSKUs: 0,
    skuStockRate: null,
    warehouseCapacity: 0,
    lowStockCount: 0,
    outOfStockCount: 0,
    stockTurnoverRatio: 0,
    inboundToday: 0,
    outboundToday: 0,
  });

  const [valuationByCategory, setValuationByCategory] = useState<any[]>([]);
  const [warehouseCapacities, setWarehouseCapacities] = useState<any[]>([]);
  const [criticalStockAlerts, setCriticalStockAlerts] = useState<any[]>([]);
  const [recentMovements, setRecentMovements] = useState<any[]>([]);
  const [stockMoves, setStockMoves] = useState<any[]>([]);
  const [movesError, setMovesError] = useState<string | null>(null);

  useEffect(() => {
    let isMounted = true;
    async function fetchJson(url: string) {
      try {
        const r = await cachedFetch(url);
        return r.ok ? await r.json() : null;
      } catch {
        return null;
      }
    }

    async function loadInventoryData() {
      try {
        setIsLoading(true);
        const [summaryRes, movesRes, whRes, alertsRes, stockRes] = await Promise.allSettled([
          fetchJson("/api/inventory/summary"),
          fetchJson("/api/inventory/stock-moves"),
          fetchJson("/api/inventory/warehouse"),
          fetchJson("/api/inventory/alerts"),
          fetchJson("/api/inventory/stock"),
        ]);

        if (!isMounted) return;

        // 1. Summary
        if (summaryRes.status === "fulfilled" && summaryRes.value?.summary) {
          const s = summaryRes.value.summary;
          const totalItems = s.totalItems?.current || 0;
          const lowStock = s.lowStock?.current || 0;
          setStats((prev) => ({
            ...prev,
            totalValuation: s.totalValue?.current || 0,
            activeSKUs: totalItems,
            lowStockCount: lowStock,
            inboundToday: s.operations?.receipts || 0,
            outboundToday: s.operations?.deliveries || 0,
            skuStockRate: computeSkuStockRate(totalItems, lowStock),
          }));
        }

        // 2. Stock Moves
        if (movesRes.status === "fulfilled" && movesRes.value) {
          const moves = Array.isArray(movesRes.value) ? movesRes.value : movesRes.value.items || [];
          setStockMoves(moves);
          setRecentMovements(
            moves.slice(0, 6).map((m: any) => ({
              id: m.reference || (m._id ? "SM-" + m._id.slice(-6).toUpperCase() : "SM-MOVE"),
              type: m.moveType === "incoming" ? "Inbound Receipt" : m.moveType === "outgoing" ? "Outbound Dispatch" : "Internal Transfer",
              partner: m.partnerName || m.responsibleId?.name || "Warehouse Staff",
              warehouse: m.sourceLocation?.warehouseId?.name || m.destinationLocation?.warehouseId?.name || "Main Warehouse",
              units: `${Array.isArray(m.lines) ? m.lines.reduce((s: number, l: any) => s + (l.demand || l.quantity || 1), 0) : 1} Units`,
              time: m.createdAt ? new Date(m.createdAt).toLocaleDateString("en-IN") : "Recent",
              status: m.moveStatus ? m.moveStatus.charAt(0).toUpperCase() + m.moveStatus.slice(1) : "Done",
            }))
          );
        } else {
          setMovesError("Failed to load dock moves");
        }

        // 3. Warehouses
        if (whRes.status === "fulfilled" && whRes.value) {
          const whList = whRes.value.warehouses || whRes.value.items || (Array.isArray(whRes.value) ? whRes.value : []);
          setWarehouseCapacities(
            whList.map((w: any) => ({
              name: w.name || "Regional Hub",
              capacity: `${w.usedCapacity || 0} / ${w.totalCapacity || 1000} Pallets`,
              used: w.totalCapacity ? Math.min(100, Math.round(((w.usedCapacity || 0) / w.totalCapacity) * 100)) : 0,
              color: "var(--accent-blue)",
            }))
          );
        }

        // 4. Alerts
        if (alertsRes.status === "fulfilled" && alertsRes.value) {
          const alertItems = alertsRes.value.alerts || alertsRes.value.items || (Array.isArray(alertsRes.value) ? alertsRes.value : []);
          setCriticalStockAlerts(
            alertItems.slice(0, 5).map((a: any) => ({
              sku: a.itemCode || a.sku || a.code || "SKU-" + (a._id || "").slice(-4).toUpperCase(),
              name: a.name || a.productName || "Stock Item",
              category: typeof a.category === "string" ? a.category : (a.category?.name || "General"),
              onHand: a.quantity ?? a.onHand ?? 0,
              safetyStock: a.reorderLevel ?? a.minStock ?? a.safetyStock ?? 10,
              unit: a.unit || a.uom?.name || "Units",
              leadDays: `${a.leadDays || 3}d`,
            }))
          );
        }

        // 5. Category valuation breakdown (exclusively from canonical Product + Stock catalog items)
        if (stockRes.status === "fulfilled" && stockRes.value) {
          const items = selectInventoryStockItems(stockRes.value);
          if (items.length > 0) {
            setValuationByCategory(buildInventoryCategoryDonuts(items).valuationSlices);
          } else {
            setValuationByCategory([]);
          }
        } else {
          setValuationByCategory([]);
        }
      } catch (err) {
        console.error("Error loading inventory dashboard:", err);
      } finally {
        if (isMounted) setIsLoading(false);
      }
    }
    loadInventoryData();
    return () => { isMounted = false; };
  }, []);

  const dailyThroughputData = useMemo(
    () => buildStockMoveThroughput(stockMoves),
    [stockMoves],
  );

  const formatCurrency = (val: number) => {
    return new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: "INR",
      maximumFractionDigits: 0,
    }).format(val);
  };

  return (
    <DashboardLayout
      sidebarSections={inventorySidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Inventory Executive Dashboard"
      pageName="Inventory Dashboard"
      breadcrumbs={[{ label: "Inventory", href: "/inventory/dashboard" }, { label: "Executive Dashboard" }]}
      userName={session?.user?.name || "Inventory Head"}
      userEmail={session?.user?.email || ""}
      userRole={session?.user?.role || "inventory"}
      onSignOut={() => signOut({ callbackUrl: "/auth/inventory" })}
    >
      <div className="space-y-8 font-mono min-w-0 max-w-full">
        {/* Header Bar (UI Kit Pattern) */}
        <div className="flex flex-col gap-5 border-b border-border pb-6 xl:flex-row xl:items-center xl:justify-between">
          <div className="min-w-0 flex-1 max-w-xl">
            <p className={PAGE_EYEBROW_CLASS}>Inventory · Operations</p>
            <h1 className={PAGE_TITLE_CLASS}>
              Inventory Operational Dashboard
            </h1>
            <p className={PAGE_SUBTITLE_CLASS}>
              Live enterprise parameters tracking valuation, warehouse capacity, and stockout prevention.
            </p>
          </div>

          <DashboardActionGroup count={3}>
            <Button
              asChild
              size="sm"
              className={DASHBOARD_ACTION_BUTTON_CLASS}
            >
              <Link href="/inventory/operations/receipts">
                <Plus className="h-3.5 w-3.5 shrink-0" />
                Inward Receipt (GRN)
              </Link>
            </Button>
            <Button
              asChild
              variant="outline"
              size="sm"
              className={DASHBOARD_ACTION_BUTTON_CLASS}
            >
              <Link href="/inventory/operations/deliveries">
                <Truck className="h-3.5 w-3.5 shrink-0 text-(--accent-blue)" />
                Dispatch Delivery
              </Link>
            </Button>
            <Button
              asChild
              variant="outline"
              size="sm"
              className={DASHBOARD_ACTION_BUTTON_CLASS}
            >
              <Link href="/inventory/stock-moves">
                <ArrowLeftRight className="h-3.5 w-3.5 shrink-0 text-(--accent-purple)" />
                Stock Moves
              </Link>
            </Button>
          </DashboardActionGroup>
        </div>

        {/* 4 Primary Inventory KPI Stat Cards */}
        {isLoading ? (
          <StatsRowSkeleton count={4} />
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4 items-stretch">
            <div className="chart-animate-in chart-delay-1 h-full">
              <StatCard
                title="Inventory Valuation"
                value={formatCurrency(stats.totalValuation)}
                icon={Package}
                iconTone="success"
                subtitle="Asset balance"
              />
            </div>
            <div className="chart-animate-in chart-delay-2 h-full">
              <StatCard
                title="Active SKU Catalog"
                value={stats.activeSKUs.toLocaleString()}
                icon={Boxes}
                iconTone="info"
                subtitle={stats.skuStockRate == null ? "No catalog SKUs" : `${stats.skuStockRate}% fulfillment rate`}
              />
            </div>
            <div className="chart-animate-in chart-delay-3 h-full">
              <StatCard
                title="Warehouse Hubs"
                value={`${warehouseCapacities.length} Active`}
                icon={Warehouse}
                iconTone="warning"
                subtitle="Facility network"
              />
            </div>
            <div className="chart-animate-in chart-delay-4 h-full">
              <StatCard
                title="Low Stock SKUs"
                value={`${Math.max(criticalStockAlerts.length, stats.lowStockCount)} Items`}
                icon={AlertTriangle}
                iconTone={Math.max(criticalStockAlerts.length, stats.lowStockCount) > 0 ? "destructive" : "muted"}
                subtitle={Math.max(criticalStockAlerts.length, stats.lowStockCount) > 0 ? "Replenishment required" : "Zero stockouts"}
              />
            </div>
          </div>
        )}

        {/* Section 2: Visual Charts Grid (UI Kit Canonical Analytics Explorer) */}
        <div className="space-y-4">
          <div className="border-b border-border pb-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <p className={PAGE_EYEBROW_CLASS}>
                Charts &amp; Analytics
              </p>
              <h2 className={SECTION_TITLE_CLASS}>
                Daily Goods Movement &amp; Throughput
              </h2>
              <p className="mt-1 font-mono text-sm text-muted-foreground">
                Interactive historical explorer. Scroll to zoom, drag to pan, use the navigator strip to jump through history.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Button asChild variant="outline" size="sm">
                <Link href="/inventory/analytics">
                  Full Analytics
                </Link>
              </Button>
            </div>
          </div>

          <AnalyticsExplorerChart
            defaultType="area"
            data={dailyThroughputData}
            series={[...STOCK_MOVE_THROUGHPUT_SERIES]}
            metricLabel="Stock Units Moved"
            currencyPrefix=""
            loading={isLoading && dailyThroughputData.length === 0}
            error={movesError}
          />
        </div>

        {/* Section 3: Warehouse Capacity & Category Valuation Breakdown */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Category Valuation Breakdown (CanvasPieChart) */}
          <div className="lg:col-span-5">
            <Card className="rounded-none border-border bg-card h-full flex flex-col justify-between">
              <CardHeader className="p-5 border-b border-border">
                <CardTitle className="font-sans text-lg tracking-[-0.05em] text-foreground">
                  Valuation by Category
                </CardTitle>
                <p className="mt-1 font-mono text-[12px] text-muted-foreground">
                  Portfolio balance across stock categories.
                </p>
              </CardHeader>
              <CardContent className="p-5 flex-1 flex flex-col justify-center">
                {valuationByCategory.some((d) => d.value > 0) ? (
                  <CanonicalDonutChart
                    data={valuationByCategory}
                    totalLabel="Valuation"
                    currencyPrefix="₹"
                    maxSlices={5}
                    layout="stacked"
                  />
                ) : (
                  <div className="py-12 text-center text-xs text-muted-foreground font-mono">
                    No catalog item valuations recorded yet
                  </div>
                )}
              </CardContent>
            </Card>
          </div>

          {/* Warehouse Capacities */}
          <div className="lg:col-span-7">
            <Card className="rounded-none border-border bg-card h-full">
              <CardHeader className="p-5 border-b border-border">
                <CardTitle className="font-sans text-lg tracking-[-0.05em] text-foreground">
                  Warehouse Utilization
                </CardTitle>
                <p className="mt-1 font-mono text-[12px] text-muted-foreground">
                  Occupancy limits across regional nodes.
                </p>
              </CardHeader>
              <CardContent className="p-5 space-y-4">
                {warehouseCapacities.length > 0 ? (
                  warehouseCapacities.map((wh, idx) => (
                    <div key={idx} className="space-y-1.5 font-mono text-xs">
                      <div className="flex justify-between items-center">
                        <span className="text-foreground">{wh.name}</span>
                        <div className="flex items-center gap-2">
                          <span className="text-muted-foreground">{wh.capacity}</span>
                          <Badge variant="outline" className="border-(--accent-blue)/40 text-(--accent-blue)">
                            {wh.used}%
                          </Badge>
                        </div>
                      </div>
                      <div className="h-1.5 w-full bg-muted">
                        <div
                          className="h-full bg-(--accent-blue) transition-all duration-300"
                          style={{ width: `${wh.used}%` }}
                        />
                      </div>
                    </div>
                  ))
                ) : (
                  <div className="py-12 text-center text-xs text-muted-foreground font-mono">
                    No warehouses configured for this organization.
                  </div>
                )}
              </CardContent>
            </Card>
          </div>
        </div>

        {/* Section 4: Critical Stock Alerts Table */}
        <Card className="rounded-none border-border bg-card">
          <CardHeader className="p-5 border-b border-border flex flex-row items-center justify-between">
            <div>
              <CardTitle className="font-sans text-lg tracking-[-0.05em] text-foreground flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-(--negative-text)" /> Critical Stockout Queue
              </CardTitle>
              <p className="mt-1 font-mono text-[12px] text-muted-foreground">
                Items falling below safety buffer thresholds.
              </p>
            </div>
            <Button
              asChild
              variant="outline"
              size="sm"
            >
              <Link href="/inventory/alerts">All Alerts ({Math.max(criticalStockAlerts.length, stats.lowStockCount)})</Link>
            </Button>
          </CardHeader>
          <CardContent className="p-0">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>SKU / Item</TableHead>
                      <TableHead>Category</TableHead>
                      <TableHead>On-Hand</TableHead>
                      <TableHead>Buffer</TableHead>
                      <TableHead className="text-right">Action</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody className="font-mono text-[13px]">
                    {criticalStockAlerts.length > 0 ? (
                      criticalStockAlerts.map((item, i) => (
                        <TableRow key={i}>
                          <TableCell>
                            <div className="font-medium text-foreground">{item.sku}</div>
                            <div className="text-[11px] text-muted-foreground truncate max-w-[200px]">
                              {item.name}
                            </div>
                          </TableCell>
                          <TableCell className="text-muted-foreground">{item.category}</TableCell>
                          <TableCell className="text-(--negative-text) font-medium">
                            {item.onHand} {item.unit}
                          </TableCell>
                          <TableCell className="text-muted-foreground">
                            {item.safetyStock} {item.unit}
                          </TableCell>
                          <TableCell className="text-right">
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 text-[11px]"
                              onClick={() => router.push("/finance/purchase-orders")}
                            >
                              Reorder
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))
                    ) : (
                      <TableRow>
                        <TableCell colSpan={5} className="py-8 text-center text-muted-foreground">
                          No critical stockouts or low stock alerts detected.
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>

        {/* Section 5: Recent Movements & Receipts */}
        <Card className="rounded-none border-border bg-card">
          <CardHeader className="p-5 border-b border-border flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <CardTitle className="font-sans text-lg tracking-[-0.05em] text-foreground">
                Recent Receipts, Dispatches & Movements
              </CardTitle>
              <p className="mt-1 font-mono text-[12px] text-muted-foreground">
                Chronological log of dock transactions and material transfers.
              </p>
            </div>
            <Button
              asChild
              variant="outline"
              size="sm"
            >
              <Link href="/inventory/stock-moves">View Full Audit Log</Link>
            </Button>
          </CardHeader>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Doc Reference</TableHead>
                  <TableHead>Operation Type</TableHead>
                  <TableHead>Partner / Origin</TableHead>
                  <TableHead>Warehouse Hub</TableHead>
                  <TableHead>Quantity</TableHead>
                  <TableHead>Timestamp</TableHead>
                  <TableHead className="text-right">Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody className="font-mono text-[13px]">
                {recentMovements.length > 0 ? (
                  recentMovements.map((move, i) => (
                    <TableRow key={i}>
                      <TableCell className="font-medium text-foreground">{move.id}</TableCell>
                      <TableCell>
                        <Badge
                          variant="outline"
                          className={
                            move.type.includes("Inbound")
                              ? "border-(--positive)/40 text-(--positive)"
                              : move.type.includes("Outbound")
                              ? "border-(--accent-blue)/40 text-(--accent-blue)"
                              : "border-(--accent-purple)/40 text-(--accent-purple)"
                          }
                        >
                          {move.type}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-muted-foreground">{move.partner}</TableCell>
                      <TableCell className="text-muted-foreground">{move.warehouse}</TableCell>
                      <TableCell className="text-foreground">{move.units}</TableCell>
                      <TableCell className="text-muted-foreground">{move.time}</TableCell>
                      <TableCell className="text-right">
                        <Badge variant="outline" className="border-border text-muted-foreground">
                          {move.status}
                        </Badge>
                      </TableCell>
                    </TableRow>
                  ))
                ) : (
                  <TableRow>
                    <TableCell colSpan={7} className="py-8 text-center text-muted-foreground">
                      No recent stock movements recorded for this organization.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>
    </DashboardLayout>
  );
}
