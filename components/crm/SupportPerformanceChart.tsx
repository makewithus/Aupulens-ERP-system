"use client";

import { useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { Loader2 } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import type { CategoricalSeriesConfig } from "@/components/charts/CanonicalCategoricalChart";

const CanonicalCategoricalChart = dynamic(
  () => import("@/components/charts/CanonicalCategoricalChart").then((m) => m.CanonicalCategoricalChart),
  { ssr: false, loading: () => <Skeleton className="h-[360px] w-full rounded-none" /> },
);

interface SupportChannelData {
  channel: string;
  tickets: number;
  time: number;
}

export function SupportPerformanceChart() {
  const [metricType, setMetricType] = useState<"tickets" | "time">("tickets");
  const [loading, setLoading] = useState(true);
  const [channelsData, setChannelsData] = useState<SupportChannelData[]>([]);

  useEffect(() => {
    fetch("/api/crm/reports/support-performance")
      .then((res) => res.json())
      .then((d) => {
        if (d.success && Array.isArray(d.data)) {
          setChannelsData(d.data);
        }
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, []);

  const series: CategoricalSeriesConfig[] = useMemo(() => {
    if (metricType === "tickets") {
      return [{ key: "tickets", name: "Resolved Tickets", color: "#A77DFF", unit: " tickets" }];
    }
    return [{ key: "time", name: "Avg Resolution Time", color: "#6CADF5", unit: " mins" }];
  }, [metricType]);

  return (
    <div className="rounded-none p-6 font-mono w-full relative border border-border bg-card text-foreground space-y-4">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 border-b border-border pb-3">
        <div>
          <h3 className="text-xs uppercase tracking-wider font-mono text-muted-foreground">
            Support Channel Performance
          </h3>
          <p className="text-[11px] text-muted-foreground mt-0.5">
            Channel volume throughput and response velocity
          </p>
        </div>

        {/* View toggle */}
        <div className="flex items-center gap-3 text-[10px]">
          <button
            onClick={() => setMetricType("tickets")}
            className={`cursor-pointer pb-0.5 relative transition-colors ${
              metricType === "tickets"
                ? "text-foreground font-bold border-b border-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            Resolved Tickets
          </button>
          <span className="select-none text-muted-foreground">|</span>
          <button
            onClick={() => setMetricType("time")}
            className={`cursor-pointer pb-0.5 relative transition-colors ${
              metricType === "time"
                ? "text-foreground font-bold border-b border-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            Resolution Time
          </button>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center justify-center min-h-[360px] gap-2 text-muted-foreground text-sm">
          <Loader2 className="h-4 w-4 animate-spin text-(--positive)" />
          Loading support telemetry…
        </div>
      ) : channelsData.length === 0 ? (
        <div className="flex items-center justify-center min-h-[360px] text-sm text-muted-foreground">
          No support cases recorded yet.
        </div>
      ) : (
        <CanonicalCategoricalChart
          defaultType="area"
          data={channelsData}
          xAxisKey="channel"
          series={series}
          metricLabel={metricType === "tickets" ? "Resolved Tickets" : "Avg Resolution Time"}
          unit={metricType === "tickets" ? " tickets" : " mins"}
          height={360}
        />
      )}
    </div>
  );
}
