"use client";

import { useEffect, useLayoutEffect, useState, useCallback, useMemo } from "react";
import dynamic from "next/dynamic";
import { motion } from "framer-motion";
import { Skeleton } from "@/components/ui/skeleton";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useThemeStore } from "@/store/themeStore";
import { BRAND_ACCENT_PALETTE } from "@/lib/constants/brandColors";
import { cachedFetch, peekCachedJson } from "@/lib/api/cachedFetch";
import { cn } from "@/lib/utils";

const AnalyticsExplorerChart = dynamic(
  () => import("@/components/charts/AnalyticsExplorerChart").then((m) => m.AnalyticsExplorerChart),
  { ssr: false, loading: () => <Skeleton className="h-[640px] w-full rounded-none" /> },
);

const CanonicalDonutChart = dynamic(
  () => import("@/components/charts/CanonicalDonutChart").then((m) => m.CanonicalDonutChart),
  { ssr: false, loading: () => <Skeleton className="h-[260px] w-full rounded-none" /> },
);

type SalesTab = "orders_trend" | "revenue_trend" | "quotation_to_order" | "status_breakdown";

const DEFAULT_TABS: Array<{ id: SalesTab; name: string }> = [
  { id: "orders_trend", name: "Orders Trend" },
  { id: "revenue_trend", name: "Revenue Trend" },
  { id: "quotation_to_order", name: "Quotation → Order Conversion" },
  { id: "status_breakdown", name: "Order Status Breakdown" },
];

export interface SalesVisualizationProps {
  availableDataTypes?: Array<{ value: string; label: string }>;
  defaultDataType?: string;
  title?: string;
  className?: string;
}

export function SalesVisualization({
  availableDataTypes,
  defaultDataType,
  title,
  className,
}: SalesVisualizationProps) {
  const theme = useThemeStore((state) => state.theme);
  const isDark = theme !== "light";

  const initialTab: SalesTab = (defaultDataType as SalesTab) || "orders_trend";
  const [activeTab, setActiveTab] = useState<SalesTab>(initialTab);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [trendData, setTrendData] = useState<
    Array<{ date: string; orders: number; revenue: number; quotations: number }>
  >([]);
  const [statusData, setStatusData] = useState<Array<{ name: string; value: number }>>([]);
  const [orderStatuses, setOrderStatuses] = useState<Array<{ name: string; value: number }>>([]);
  const [quotationStatuses, setQuotationStatuses] = useState<Array<{ name: string; value: number }>>([]);

  const useClientLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

  useClientLayoutEffect(() => {
    const cachedTrend = peekCachedJson<any>("/api/sales/visualization?type=orders_trend&dateRange=365");
    const cachedStatus = peekCachedJson<any>("/api/sales/visualization?type=status_breakdown&dateRange=365");
    if (cachedTrend || cachedStatus) {
      if (cachedTrend) setTrendData(Array.isArray(cachedTrend.data) ? cachedTrend.data : []);
      if (cachedStatus) {
        setStatusData(Array.isArray(cachedStatus.data) ? cachedStatus.data : []);
        setOrderStatuses(Array.isArray(cachedStatus.orderStatuses) ? cachedStatus.orderStatuses : []);
        setQuotationStatuses(Array.isArray(cachedStatus.quotationStatuses) ? cachedStatus.quotationStatuses : []);
      }
      setIsLoading(false);
    }
  }, []);

  const fetchData = useCallback(async () => {
    const hasWarm = Boolean(peekCachedJson("/api/sales/visualization?type=orders_trend&dateRange=365"));
    try {
      if (!hasWarm) {
        setIsLoading(true);
      }
      setLoadError(null);

      // Fetch 365 days of authentic sales telemetry
      const [trendRes, statusRes] = await Promise.all([
        cachedFetch("/api/sales/visualization?type=orders_trend&dateRange=365"),
        cachedFetch("/api/sales/visualization?type=status_breakdown&dateRange=365"),
      ]);

      if (trendRes.ok) {
        const json = await trendRes.json();
        setTrendData(Array.isArray(json.data) ? json.data : []);
      } else {
        setLoadError("Couldn't load sales telemetry. Try refreshing.");
      }

      if (statusRes.ok) {
        const json = await statusRes.json();
        setStatusData(Array.isArray(json.data) ? json.data : []);
        setOrderStatuses(Array.isArray(json.orderStatuses) ? json.orderStatuses : []);
        setQuotationStatuses(Array.isArray(json.quotationStatuses) ? json.quotationStatuses : []);
      }
    } catch (err) {
      console.error("Error fetching sales visualization:", err);
      setLoadError("Couldn't load sales telemetry. Try refreshing.");
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Map real database records into canonical FlowDataPoint structure for AnalyticsExplorerChart
  const explorerData = useMemo(() => {
    if (!trendData || trendData.length === 0) return [];

    if (activeTab === "revenue_trend") {
      return trendData.map((d) => ({
        date: d.date,
        value: d.revenue,
        revenue: d.revenue,
      }));
    }

    if (activeTab === "quotation_to_order") {
      return trendData.map((d) => ({
        date: d.date,
        value: d.orders,
        orders: d.orders,
        quotations: d.quotations,
      }));
    }

    // Default: orders_trend
    return trendData.map((d) => ({
      date: d.date,
      value: d.orders,
      orders: d.orders,
    }));
  }, [trendData, activeTab]);

  const explorerSeries = useMemo(() => {
    if (activeTab === "revenue_trend") {
      return [{ key: "revenue", name: "Invoiced Revenue", color: "#8AE06C" }];
    }
    if (activeTab === "quotation_to_order") {
      return [
        { key: "orders", name: "Confirmed Orders", color: "#8AE06C" },
        { key: "quotations", name: "Quotations", color: "#6CADF5" },
      ];
    }
    return [{ key: "orders", name: "Confirmed Orders", color: "#6CADF5" }];
  }, [activeTab]);

  const tabs = useMemo(() => {
    if (availableDataTypes && availableDataTypes.length > 0) {
      return availableDataTypes.map((t) => ({
        id: t.value as SalesTab,
        name: t.label,
      }));
    }
    return DEFAULT_TABS;
  }, [availableDataTypes]);

  return (
    <div className={cn("space-y-6 font-mono w-full", className)}>
      {/* Horizontal Tabs Switcher */}
      <div className="flex gap-8 border-b border-border overflow-x-auto">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActiveTab(tab.id)}
            className={`pb-3 font-mono text-[11px] uppercase tracking-wider transition-colors relative whitespace-nowrap cursor-pointer ${
              activeTab === tab.id
                ? "text-foreground font-medium"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {tab.name}
            {activeTab === tab.id && (
              <motion.span
                layoutId="sales-visualization-active-tab"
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

      {/* Explorer / Status Content */}
      {activeTab !== "status_breakdown" ? (
        <div className="space-y-3">
          <div className="border-b border-border pb-3">
            <h2 className="font-sans text-2xl tracking-[-0.05em] text-foreground">
              {activeTab === "revenue_trend"
                ? "Invoiced Sales Revenue Velocity"
                : activeTab === "quotation_to_order"
                ? "Quotation Intake vs. Confirmed Order Conversion"
                : "Daily Confirmed Orders Intake"}
            </h2>
            <p className="mt-1 font-mono text-[13px] text-muted-foreground">
              Interactive historical explorer. Scroll to zoom, drag to pan, use the navigator strip to jump through history.
            </p>
          </div>

          <AnalyticsExplorerChart
            key={activeTab}
            defaultType="area"
            data={explorerData}
            series={explorerSeries}
            metricLabel={
              activeTab === "revenue_trend"
                ? "Invoiced Revenue"
                : activeTab === "quotation_to_order"
                ? "Orders & Quotations"
                : "Orders Placed"
            }
            currencyPrefix={activeTab === "revenue_trend" ? "₹" : ""}
            loading={isLoading && trendData.length === 0}
            error={loadError}
          />
        </div>
      ) : (
        <div className="space-y-3">
          <div className="border-b border-border pb-3">
            <h2 className="font-sans text-2xl tracking-[-0.05em] text-foreground">
              Order &amp; Quotation Status Distribution
            </h2>
            <p className="mt-1 font-mono text-[13px] text-muted-foreground">
              Separated lifecycle state breakdown across confirmed orders and quotations.
            </p>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-6">
              <Card className="rounded-none border-border bg-card p-6 h-full flex flex-col justify-center">
                {statusData.length > 0 ? (
                  <CanonicalDonutChart
                    data={statusData}
                    totalLabel="Orders & Quotes"
                    currencyPrefix=""
                    maxSlices={6}
                    layout="stacked"
                  />
                ) : (
                  <div className="text-center py-12 text-xs font-mono text-muted-foreground">
                    No status data recorded for this period
                  </div>
                )}
              </Card>
            </div>

            <div className="lg:col-span-6">
              <Card className="rounded-none border-border bg-card p-6 h-full font-mono">
                <CardHeader className="p-0 pb-4 border-b border-border">
                  <CardTitle className="font-sans text-lg tracking-[-0.05em] text-foreground">
                    Status Volume Ledger
                  </CardTitle>
                </CardHeader>
                <CardContent className="p-0 pt-4 space-y-4">
                  {(orderStatuses.length > 0 || quotationStatuses.length > 0) ? (
                    <>
                      {orderStatuses.length > 0 && (
                        <div className="space-y-2">
                          <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Orders</p>
                          {orderStatuses.map((item, idx) => (
                            <div
                              key={`order-${item.name}`}
                              className="flex items-center justify-between border-b border-border/40 pb-2 text-xs"
                            >
                              <span className="flex items-center gap-2 text-muted-foreground capitalize">
                                <span
                                  className="h-2 w-2 rounded-none"
                                  style={{
                                    backgroundColor:
                                      BRAND_ACCENT_PALETTE[idx % BRAND_ACCENT_PALETTE.length],
                                  }}
                                />
                                {item.name.replace(/_/g, " ")}
                              </span>
                              <span className="tabular-nums font-medium text-foreground">
                                {item.value.toLocaleString()}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                      {quotationStatuses.length > 0 && (
                        <div className="space-y-2">
                          <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Quotations</p>
                          {quotationStatuses.map((item, idx) => (
                            <div
                              key={`quote-${item.name}`}
                              className="flex items-center justify-between border-b border-border/40 pb-2 text-xs"
                            >
                              <span className="flex items-center gap-2 text-muted-foreground capitalize">
                                <span
                                  className="h-2 w-2 rounded-none"
                                  style={{
                                    backgroundColor:
                                      BRAND_ACCENT_PALETTE[(orderStatuses.length + idx) % BRAND_ACCENT_PALETTE.length],
                                  }}
                                />
                                {item.name.replace(/_/g, " ")}
                              </span>
                              <span className="tabular-nums font-medium text-foreground">
                                {item.value.toLocaleString()}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </>
                  ) : (
                    statusData.map((item, idx) => (
                      <div
                        key={item.name}
                        className="flex items-center justify-between border-b border-border/40 pb-2 text-xs"
                      >
                        <span className="flex items-center gap-2 text-muted-foreground capitalize">
                          <span
                            className="h-2 w-2 rounded-none"
                            style={{
                              backgroundColor:
                                BRAND_ACCENT_PALETTE[idx % BRAND_ACCENT_PALETTE.length],
                            }}
                          />
                          {item.name.replace(/_/g, " ")}
                        </span>
                        <span className="tabular-nums font-medium text-foreground">
                          {item.value.toLocaleString()}
                        </span>
                      </div>
                    ))
                  )}
                </CardContent>
              </Card>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
