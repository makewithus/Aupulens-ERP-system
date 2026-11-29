"use client";

import { useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { Skeleton } from "@/components/ui/skeleton";
import { cachedFetch } from "@/lib/api/cachedFetch";
import type { CategoricalSeriesConfig } from "@/components/charts/CanonicalCategoricalChart";

const CanonicalCategoricalChart = dynamic(
  () => import("@/components/charts/CanonicalCategoricalChart").then((m) => m.CanonicalCategoricalChart),
  { ssr: false, loading: () => <Skeleton className="h-[360px] w-full rounded-none" /> },
);

interface RenewalSummary {
  expiring7: number;
  expiring30: number;
  expiring60: number;
  expiring90: number;
  expiredActive: number;
  renewalPipelineValue90Days: number;
}

const EMPTY_RENEWAL_SUMMARY: RenewalSummary = {
  expiring7: 0,
  expiring30: 0,
  expiring60: 0,
  expiring90: 0,
  expiredActive: 0,
  renewalPipelineValue90Days: 0,
};

export function UpcomingRenewalsChart() {
  const [loading, setLoading] = useState(true);
  const [summary, setSummary] = useState<RenewalSummary>(EMPTY_RENEWAL_SUMMARY);

  useEffect(() => {
    cachedFetch("/api/crm/renewals")
      .then((res) => res.json())
      .then((d) => {
        if (d.success && d.data) {
          setSummary(d.data);
        }
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, []);

  const chartData = useMemo(() => {
    return [
      { label: "Within 7 days", contracts: summary.expiring7 },
      { label: "Within 30 days", contracts: summary.expiring30 },
      { label: "Within 60 days", contracts: summary.expiring60 },
      { label: "Within 90 days", contracts: summary.expiring90 },
      { label: "Expired", contracts: summary.expiredActive },
    ];
  }, [summary]);

  const series: CategoricalSeriesConfig[] = useMemo(() => [
    { key: "contracts", name: "Contracts", color: "#6CADF5", unit: " contracts" },
  ], []);

  const hasContracts = chartData.some((c) => c.contracts > 0);

  function fmtHeader(v: number) {
    if (v >= 10000000) return "₹" + (v / 10000000).toFixed(2) + " Cr";
    if (v >= 100000) return "₹" + (v / 100000).toFixed(2) + " L";
    return "₹" + v.toLocaleString("en-IN");
  }

  return (
    <div className="border border-border bg-card rounded-none p-6 font-mono w-full relative text-foreground space-y-4">
      <div className="flex justify-between items-center gap-4 border-b border-border pb-3">
        <div>
          <h3 className="text-xs uppercase tracking-wider font-mono text-muted-foreground">Upcoming Renewals</h3>
          <p className="text-[11px] text-muted-foreground mt-0.5">Contracts by expiry window</p>
        </div>
        <div className="text-right">
          <span className="text-[10px] text-muted-foreground uppercase tracking-wider block">Renewal Pipeline (90d)</span>
          <span className="text-lg font-medium font-sans tabular-nums text-(--ai)">{fmtHeader(summary.renewalPipelineValue90Days || 0)}</span>
        </div>
      </div>

      {!hasContracts && !loading ? (
        <div className="flex items-center justify-center min-h-[340px] text-sm text-muted-foreground">
          No contracts due for renewal in the next 90 days.
        </div>
      ) : (
        <CanonicalCategoricalChart
          defaultType="area"
          data={chartData}
          xAxisKey="label"
          series={series}
          metricLabel="Expiring Contracts"
          unit=" contracts"
          height={340}
          loading={loading}
        />
      )}

      {/* Visual Legend */}
      <div className="pt-3 border-t border-border flex flex-wrap items-center justify-between gap-2 text-[10px]">
        {chartData.map((b) => (
          <div key={b.label} className="flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-none inline-block bg-[#6CADF5]" />
            <span className="text-muted-foreground">{b.label}:</span>
            <span className="font-medium text-foreground">{b.contracts}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
