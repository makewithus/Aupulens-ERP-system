"use client";

import { useEffect, useState, useMemo } from "react";
import dynamic from "next/dynamic";
import { Loader2 } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { cachedFetch } from "@/lib/api/cachedFetch";
import type { CategoricalSeriesConfig } from "@/components/charts/CanonicalCategoricalChart";

const CanonicalCategoricalChart = dynamic(
  () => import("@/components/charts/CanonicalCategoricalChart").then((m) => m.CanonicalCategoricalChart),
  { ssr: false, loading: () => <Skeleton className="h-[360px] w-full rounded-none" /> },
);

const CanonicalDonutChart = dynamic(
  () => import("@/components/charts/CanonicalDonutChart").then((m) => m.CanonicalDonutChart),
  { ssr: false, loading: () => <Skeleton className="h-[260px] w-full rounded-none" /> },
);

const EMPTY_CHURN_COHORTS = [
  { name: "Low Risk", value: 0, color: "#8AE06C" },
  { name: "Medium Risk", value: 0, color: "#F1DF38" },
  { name: "High Risk", value: 0, color: "#6CADF5" },
  { name: "Critical Risk", value: 0, color: "#F56868" },
];

export function ChurnRiskChart() {
  const [loading, setLoading] = useState(true);
  const [cohorts, setCohorts] = useState<{ name: string; value: number; color: string }[]>(EMPTY_CHURN_COHORTS);

  useEffect(() => {
    cachedFetch("/api/crm/churn")
      .then((res) => res.json())
      .then((d) => {
        if (d.success && d.data) {
          const s = d.data;
          const built = [
            { name: "Low Risk", value: s.low || 0, color: "#8AE06C" },
            { name: "Medium Risk", value: s.medium || 0, color: "#F1DF38" },
            { name: "High Risk", value: s.high || 0, color: "#6CADF5" },
            { name: "Critical Risk", value: s.critical || 0, color: "#F56868" },
          ];
          setCohorts(built);
        }
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, []);

  const total = cohorts.reduce((s, c) => s + c.value, 0);

  const chartData = useMemo(() => {
    return cohorts.map((c) => ({
      name: c.name,
      accounts: c.value,
    }));
  }, [cohorts]);

  const series: CategoricalSeriesConfig[] = useMemo(() => [
    { key: "accounts", name: "Accounts", color: "#8AE06C", unit: " accounts" },
  ], []);

  return (
    <div className="border border-border bg-card rounded-none p-6 font-mono w-full relative flex flex-col text-foreground space-y-6">
      <div className="flex justify-between items-center gap-4 border-b border-border pb-3">
        <div>
          <h3 className="text-xs uppercase tracking-wider font-mono text-muted-foreground">
            Churn Risk Segments
          </h3>
          <p className="text-[11px] text-muted-foreground mt-0.5">Account health risk cohorts breakdown</p>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center justify-center min-h-[360px] gap-2 text-muted-foreground text-sm">
          <Loader2 className="h-4 w-4 animate-spin text-(--positive)" />
          Loading churn telemetry…
        </div>
      ) : total === 0 ? (
        <div className="flex items-center justify-center min-h-[360px] text-sm text-muted-foreground">
          No accounts scored for churn risk yet.
        </div>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">
          {/* Main Canonical Categorical Explorer Chart */}
          <div className="xl:col-span-8">
            <CanonicalCategoricalChart
              defaultType="area"
              data={chartData}
              xAxisKey="name"
              series={series}
              metricLabel="Accounts at Risk"
              unit=" accounts"
              height={360}
              loading={loading}
            />
          </div>

          {/* Side Companion Donut Breakdown (Canonical Donut Chart) */}
          <div className="xl:col-span-4 border border-border bg-card p-4 flex flex-col justify-center">
            <h4 className="font-mono text-xs uppercase tracking-wider text-muted-foreground mb-3 text-center">
              Risk Breakdown
            </h4>
            <CanonicalDonutChart
              data={cohorts.filter((c) => c.value > 0)}
              totalLabel="Active Accounts"
              currencyPrefix=""
              layout="stacked"
            />
          </div>
        </div>
      )}
    </div>
  );
}
