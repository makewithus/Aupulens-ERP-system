"use client";

import React, { useEffect, useState, useMemo } from "react";
import dynamic from "next/dynamic";
import { Loader2, CheckCircle2, Clock, AlertTriangle, ShieldCheck, Headphones } from "lucide-react";
import { motion } from "framer-motion";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { CanonicalCategoricalChart } from "@/components/charts/CanonicalCategoricalChart";

const AnalyticsExplorerChart = dynamic(
  () => import("@/components/charts/AnalyticsExplorerChart").then((m) => m.AnalyticsExplorerChart),
  { ssr: false, loading: () => <Skeleton className="h-[560px] w-full rounded-none" /> },
);

interface SupportChannelData {
  channel: string;
  tickets: number;
  resolved?: number;
  time: number;
}

interface TimelinePoint {
  date: string;
  value: number;
  inflow: number;
  outflow: number;
  net: number;
  tickets: number;
  resolved: number;
  avgResolutionTime: number;
  [key: string]: any;
}

interface SupportMetrics {
  totalCases: number;
  resolvedCases: number;
  openCases: number;
  slaCompliance: number;
  avgResolutionMins: number;
}

const CHANNEL_COLORS = [
  "#A77DFF", // Brand Purple
  "#6CADF5", // Brand Blue
  "#8AE06C", // Brand Green
  "#F1DF38", // Brand Yellow
  "#F56868", // Brand Coral
  "#B595FF", // Lavender
  "#88C2FF", // Sky
  "#757575", // Secondary Grey
];

export const SUPPORT_THROUGHPUT_SERIES = [
  { key: "inflow", name: "Incoming Tickets", color: "#6CADF5" },
  { key: "resolved", name: "Resolved Tickets", color: "#A77DFF" },
];

/** Build support telemetry points without clobbering resolved counts or omitting channel keys on fallback. */
export function buildSupportExplorerData(
  timelineData: ReadonlyArray<TimelinePoint>,
  channelsData: ReadonlyArray<SupportChannelData>,
  todayDate = new Date().toISOString().split("T")[0],
): Array<{ date: string; value: number; inflow: number; resolved: number; [key: string]: any }> {
  if (timelineData.length > 0) {
    return timelineData.map((p) => {
      const incoming = Number(p.inflow ?? p.tickets ?? 0) || 0;
      const resolved = Number(p.resolved ?? 0) || 0;
      return {
        ...p,
        date: p.date,
        inflow: incoming,
        resolved,
        value: resolved,
      };
    });
  }

  if (channelsData.length === 0) {
    return [];
  }

  const totalTickets = channelsData.reduce((acc, c) => acc + (Number(c.tickets) || 0), 0);
  const channelFields: Record<string, number> = {};
  for (const c of channelsData) {
    channelFields[c.channel] = (channelFields[c.channel] || 0) + (Number(c.tickets) || 0);
  }
  return [
    {
      date: todayDate,
      value: totalTickets,
      inflow: totalTickets,
      resolved: 0,
      ...channelFields,
    },
  ];
}

export function SupportPerformanceChart() {
  const [viewMode, setViewMode] = useState<"throughput" | "channels">("throughput");
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [channelsData, setChannelsData] = useState<SupportChannelData[]>([]);
  const [timelineData, setTimelineData] = useState<TimelinePoint[]>([]);
  const [metrics, setMetrics] = useState<SupportMetrics>({
    totalCases: 0,
    resolvedCases: 0,
    openCases: 0,
    slaCompliance: 100,
    avgResolutionMins: 0,
  });

  useEffect(() => {
    fetch("/api/crm/reports/support-performance")
      .then((res) => res.json())
      .then((d) => {
        if (d.success && d.data) {
          if (Array.isArray(d.data)) {
            // Legacy format fallback
            setChannelsData(d.data);
            const total = d.data.reduce((acc: number, c: any) => acc + (c.tickets || 0), 0);
            setMetrics({
              totalCases: total,
              resolvedCases: total,
              openCases: 0,
              slaCompliance: 100,
              avgResolutionMins: d.data[0]?.time || 0,
            });
          } else {
            if (Array.isArray(d.data.channels)) setChannelsData(d.data.channels);
            if (Array.isArray(d.data.timeline)) setTimelineData(d.data.timeline);
            if (d.data.metrics) setMetrics(d.data.metrics);
          }
        } else {
          setFailed(true);
        }
        setLoading(false);
      })
      .catch(() => {
        setFailed(true);
        setLoading(false);
      });
  }, []);

  // Primary Throughput series (Incoming Cases vs Resolved Tickets)
  const throughputSeries = useMemo(() => SUPPORT_THROUGHPUT_SERIES, []);

  // Category Channel series
  const channelSeries = useMemo(() => {
    return channelsData.map((c, i) => ({
      key: c.channel,
      name: c.channel,
      color: CHANNEL_COLORS[i % CHANNEL_COLORS.length],
    }));
  }, [channelsData]);

  // Chart data formatted for AnalyticsExplorerChart
  const explorerChartData = useMemo(
    () => buildSupportExplorerData(timelineData, channelsData),
    [timelineData, channelsData],
  );

  return (
    <div className="border border-border bg-card rounded-none font-mono w-full relative transition-colors duration-200">
      {/* ── Top Header Strip ── */}
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4 p-4 border-b border-border">
        <div>
          <div className="flex items-center gap-2">
            <span className="relative flex h-2 w-2">
              <span className="absolute inset-0 rounded-full bg-(--positive) chart-beacon" />
              <span className="relative h-2 w-2 rounded-full bg-(--positive)" />
            </span>
            <h2 className="text-xs uppercase tracking-wider font-mono text-muted-foreground">
              Support Channel & Resolution Velocity
            </h2>
            <span className="text-[10px] uppercase font-mono px-1.5 py-0.5 rounded-none bg-(--positive)/10 text-(--positive) border border-(--positive)/30">
              Live Daily Telemetry
            </span>
          </div>
          <p className="text-[11px] text-muted-foreground mt-0.5">
            Continuous case resolution throughput · Real-time service velocity & SLA telemetry
          </p>
        </div>

        {/* ── View Toggle (Sliding indicator per UI Kit specification) ── */}
        <div role="tablist" aria-label="Support Telemetry View" className="inline-flex border border-border font-mono text-[11px] bg-muted/40">
          {(["throughput", "channels"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              role="tab"
              aria-selected={viewMode === mode}
              onClick={() => setViewMode(mode)}
              className={cn(
                "relative px-3 py-1.5 transition-colors cursor-pointer",
                viewMode === mode ? "text-foreground font-medium" : "text-muted-foreground hover:text-foreground"
              )}
            >
              {viewMode === mode && (
                <motion.span
                  layoutId="support-view-indicator"
                  className="absolute inset-x-0 bottom-0 h-[2px] bg-primary"
                  transition={{ type: "spring", stiffness: 450, damping: 36, mass: 0.7 }}
                />
              )}
              {mode === "throughput" ? "Resolution Throughput" : "By Support Channel"}
            </button>
          ))}
        </div>
      </div>

      {/* ── Top KPI Stat Cards ── */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 p-4 border-b border-border bg-muted/10">
        <div className="p-3 border border-border bg-card/60 rounded-none">
          <div className="flex items-center justify-between text-muted-foreground text-[10px] uppercase tracking-wider">
            <span>Resolved Cases</span>
            <CheckCircle2 className="h-3.5 w-3.5 text-(--positive)" />
          </div>
          <div className="mt-1 text-xl font-sans font-semibold tabular-nums text-foreground">
            {metrics.resolvedCases}
            <span className="text-xs font-mono font-normal text-muted-foreground ml-1.5">
              / {metrics.totalCases}
            </span>
          </div>
        </div>

        <div className="p-3 border border-border bg-card/60 rounded-none">
          <div className="flex items-center justify-between text-muted-foreground text-[10px] uppercase tracking-wider">
            <span>Active Cases</span>
            <Headphones className="h-3.5 w-3.5 text-(--info)" />
          </div>
          <div className="mt-1 text-xl font-sans font-semibold tabular-nums text-foreground">
            {metrics.openCases}
            <span className="text-xs font-mono font-normal text-muted-foreground ml-1.5">
              in queue
            </span>
          </div>
        </div>

        <div className="p-3 border border-border bg-card/60 rounded-none">
          <div className="flex items-center justify-between text-muted-foreground text-[10px] uppercase tracking-wider">
            <span>Avg Resolution</span>
            <Clock className="h-3.5 w-3.5 text-(--brand-purple)" />
          </div>
          <div className="mt-1 text-xl font-sans font-semibold tabular-nums text-foreground">
            {metrics.avgResolutionMins}
            <span className="text-xs font-mono font-normal text-muted-foreground ml-1.5">
              mins
            </span>
          </div>
        </div>

        <div className="p-3 border border-border bg-card/60 rounded-none">
          <div className="flex items-center justify-between text-muted-foreground text-[10px] uppercase tracking-wider">
            <span>SLA Compliance</span>
            <ShieldCheck className="h-3.5 w-3.5 text-(--positive)" />
          </div>
          <div className="mt-1 text-xl font-sans font-semibold tabular-nums text-foreground">
            {metrics.slaCompliance}%
            <span className="text-xs font-mono font-normal text-muted-foreground ml-1.5">
              adherence
            </span>
          </div>
        </div>
      </div>

      {/* ── Content View: Canonical Financial/Telemetry Analytics Explorer Chart ── */}
      {loading ? (
        <div className="flex items-center justify-center min-h-[460px] gap-2 text-muted-foreground text-sm">
          <Loader2 className="h-4 w-4 animate-spin text-(--positive)" />
          Loading support telemetry…
        </div>
      ) : failed ? (
        <div role="alert" className="flex items-center justify-center min-h-[460px] text-sm text-(--negative-text)">
          Couldn&apos;t load support telemetry. Please try again later.
        </div>
      ) : explorerChartData.length === 0 ? (
        <div className="flex items-center justify-center min-h-[460px] text-sm text-muted-foreground">
          No support telemetry recorded yet.
        </div>
      ) : viewMode === "throughput" ? (
        <AnalyticsExplorerChart
          defaultType="line"
          data={explorerChartData}
          series={throughputSeries}
          primaryMetricKey="inflow"
          metricLabel="Incoming Tickets"
          loading={loading}
          error={null}
          className="border-t-0 border-x-0 border-b-0"
        />
      ) : timelineData.length === 0 && channelsData.length > 0 ? (
        <CanonicalCategoricalChart
          data={channelsData}
          xAxisKey="channel"
          series={[{ key: "tickets", name: "Tickets", color: "#6CADF5" }]}
          defaultType="bar"
          stackBars={false}
          metricLabel="Channel Tickets"
          emptyMessage="No support channel data recorded yet."
          className="border-t-0 border-x-0 border-b-0"
        />
      ) : (
        <AnalyticsExplorerChart
          defaultType="bar"
          data={explorerChartData}
          series={channelSeries.length > 0 ? channelSeries : throughputSeries}
          primaryMetricKey={channelSeries.length > 0 ? undefined : "inflow"}
          metricLabel={channelSeries.length > 0 ? "Channel Tickets" : "Incoming Tickets"}
          loading={loading}
          error={null}
          className="border-t-0 border-x-0 border-b-0"
        />
      )}

      {/* ── Channel Volume Breakdown Table / Grid ── */}
      {channelsData.length > 0 && (
        <div className="p-4 border-t border-border bg-card/40">
          <div className="flex items-center justify-between pb-3 border-b border-border/60">
            <h4 className="text-[11px] uppercase tracking-wider font-mono text-muted-foreground">
              Support Channel Distribution & Throughput
            </h4>
            <span className="text-[10px] text-muted-foreground">
              {channelsData.length} active channels
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3 mt-3">
            {channelsData.map((c, idx) => {
              const color = CHANNEL_COLORS[idx % CHANNEL_COLORS.length];
              const resolvedCount = typeof c.resolved === "number" ? c.resolved : c.tickets;
              const rate = c.tickets > 0 ? Math.round((resolvedCount / c.tickets) * 100) : 100;

              return (
                <div
                  key={c.channel}
                  className="p-3 border border-border bg-card/80 rounded-none flex flex-col justify-between"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 truncate">
                      <span className="h-2 w-2 rounded-full shrink-0" style={{ backgroundColor: color }} />
                      <span className="text-xs font-mono text-foreground truncate">{c.channel}</span>
                    </div>
                    <span className="text-[10px] font-mono px-1.5 py-0.5 border border-border bg-muted/60 text-foreground">
                      {c.tickets} cases
                    </span>
                  </div>

                  <div className="mt-3 pt-2 border-t border-border/40 flex items-center justify-between text-[11px] text-muted-foreground">
                    <span>Avg {c.time > 0 ? `${c.time}m` : "< 15m"}</span>
                    <span className="text-(--positive) font-mono">{rate}% resolved</span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
