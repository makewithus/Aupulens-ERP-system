"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { Loader2 } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { cachedFetch } from "@/lib/api/cachedFetch";

const CanonicalDonutChart = dynamic(
  () => import("@/components/charts/CanonicalDonutChart").then((m) => m.CanonicalDonutChart),
  { ssr: false, loading: () => <Skeleton className="h-[260px] w-full rounded-none" /> },
);

/**
 * CH-12 / AC-CH-12a (§63.5 meaning colours): favourable green, attention yellow, adverse red. "High" is red,
 * never blue; Critical is a deeper red.
 */
export const CHURN_RISK_COLORS = { low: "#8AE06C", medium: "#F1DF38", high: "#F56868", critical: "#C62828" } as const;

const EMPTY_CHURN_COHORTS = [
  { name: "Low Risk", value: 0, color: CHURN_RISK_COLORS.low },
  { name: "Medium Risk", value: 0, color: CHURN_RISK_COLORS.medium },
  { name: "High Risk", value: 0, color: CHURN_RISK_COLORS.high },
  { name: "Critical Risk", value: 0, color: CHURN_RISK_COLORS.critical },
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
            { name: "Low Risk", value: s.low || 0, color: CHURN_RISK_COLORS.low },
            { name: "Medium Risk", value: s.medium || 0, color: CHURN_RISK_COLORS.medium },
            { name: "High Risk", value: s.high || 0, color: CHURN_RISK_COLORS.high },
            { name: "Critical Risk", value: s.critical || 0, color: CHURN_RISK_COLORS.critical },
          ];
          setCohorts(built);
        }
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, []);

  const total = cohorts.reduce((s, c) => s + c.value, 0);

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
        <div className="grid grid-cols-1 gap-6">
          {/* Side Companion Donut Breakdown (Canonical Donut Chart) */}
          <div className="border border-border bg-card p-4 flex flex-col justify-center">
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
