"use client";

/**
 * CH-09 (PRD §63.6): Inventory analytics on the metrics layer. Stock value (closing, month grain) ties to the
 * inventory control accounts on the BS; value and quantity by warehouse; movement quantities by type. All
 * aggregated on the server in one batch request; order and batch counts come from one status route.
 */
import { useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { Boxes, PackageCheck, ShoppingCart, Layers } from "lucide-react";
import { AupulensChart } from "@/components/charts/AupulensChart";
import { StatCard } from "@/components/admin/StatCard";
import { Skeleton } from "@/components/ui/skeleton";
import { useMetrics, type MetricQuery } from "@/lib/analytics/metrics/useMetrics";
import { formatMetricValue } from "@/lib/format/money";
import { monthEnd, monthStart } from "@/components/finance/charts/FinanceCharts";
import { today } from "@/components/finance/statements/shared";

const CanonicalCategoricalChart = dynamic(
  () => import("@/components/charts/CanonicalCategoricalChart").then((m) => m.CanonicalCategoricalChart),
  { ssr: false, loading: () => <Skeleton className="h-[320px] w-full rounded-none" /> },
);

type StatusCounts = { orders: Array<{ status: string; count: number }>; batches: Array<{ status: string; count: number }> };
const sum = (r: Array<{ count: number }> = []) => r.reduce((a, x) => a + x.count, 0);

export function InventoryCharts() {
  const t = today();
  const queries = useMemo((): MetricQuery[] => [
    { metric: "inv.stock_value", from: monthStart(t, 12), to: monthEnd(t), grain: "month" },
    { metric: "inv.stock_value", from: t, to: t, grain: "day" },
    { metric: "inv.stock_qty", from: t, to: t, grain: "day" },
    { metric: "inv.movement_qty", from: monthStart(t, 5), to: monthEnd(t), grain: "month" },
  ], [t]);
  const { data, loading, error, reload } = useMetrics(queries);
  const [valueLine, valueNow, qtyNow, moves] = data ?? [];
  const common = { loading, error, onRetry: reload };

  const [counts, setCounts] = useState<StatusCounts | null>(null);
  const [countsError, setCountsError] = useState(false);
  useEffect(() => {
    fetch("/api/inventory/analytics/status")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then(setCounts)
      .catch(() => setCountsError(true));
  }, []);
  const countValue = (r?: Array<{ count: number }>) => (countsError ? "--" : r ? sum(r).toLocaleString("en-IN") : "…");

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4 items-stretch">
        <StatCard title="Stock value" value={loading ? "…" : formatMetricValue(valueNow?.total, "INR")} subtitle="Valued stock moves, as at today" icon={PackageCheck} iconTone="success" />
        <StatCard title="Stock quantity" value={loading ? "…" : formatMetricValue(qtyNow?.total, "qty")} subtitle="On hand across warehouses" icon={Boxes} iconTone="info" />
        <StatCard title="Inventory orders" value={countValue(counts?.orders)} subtitle="All orders, every status" icon={ShoppingCart} iconTone="purple" />
        <StatCard title="Batches" value={countValue(counts?.batches)} subtitle="All batches, every status" icon={Layers} iconTone="warning" />
      </div>
      <AupulensChart kind="line" title="Stock value" subtitle="Closing value at each month end; ties to the inventory accounts on the balance sheet" data={valueLine} emptyReason="No valued stock moves yet" {...common} />
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        <AupulensChart kind="bar" title="Stock value by warehouse" subtitle="As at today" data={valueNow} emptyReason="No valued stock moves yet" {...common} />
        <AupulensChart kind="bar" title="Stock quantity by warehouse" subtitle="On hand as at today" data={qtyNow} emptyReason="No stock on hand" {...common} />
      </div>
      <AupulensChart kind="stacked_bar" title="Movement quantities by type" subtitle="Receipts, deliveries, adjustments, internal transfers and production, by month (IST)" data={moves} emptyReason="No executed stock moves in the last 6 months" {...common} />
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <CanonicalCategoricalChart
          title="Order status"
          subtitle="Every inventory order, counted on the server"
          data={counts?.orders ?? []}
          xAxisKey="status"
          series={[{ key: "count", name: "Orders", color: "#6CADF5", unit: " orders" }]}
          defaultType="bar"
          metricLabel="Total orders"
          emptyMessage={countsError ? "Couldn't load order counts" : "No inventory orders"}
        />
        <CanonicalCategoricalChart
          title="Batch status"
          subtitle="Every batch, counted on the server"
          data={counts?.batches ?? []}
          xAxisKey="status"
          series={[{ key: "count", name: "Batches", color: "#8AE06C", unit: " batches" }]}
          defaultType="bar"
          metricLabel="Total batches"
          emptyMessage={countsError ? "Couldn't load batch counts" : "No batches"}
        />
      </div>
    </div>
  );
}
