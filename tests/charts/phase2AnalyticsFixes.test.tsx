import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, expect } from "vitest";
import {
  buildAdminFinanceChartData,
  buildAdminSalesChartData,
} from "@/lib/admin/analyticsTransform";
import {
  AnalyticsExplorerChart,
  computeCustomBucketRow,
  computeCustomWindowTotal,
  resolveCustomHeaderMetric,
} from "@/components/charts/AnalyticsExplorerChart";
import {
  SUPPORT_THROUGHPUT_SERIES,
  buildSupportExplorerData,
} from "@/components/crm/SupportPerformanceChart";
import { buildMonthlyShipmentsChartData } from "@/lib/manufacturing/reportTransform";
import { CanonicalCategoricalChart } from "@/components/charts/CanonicalCategoricalChart";

const root = path.resolve(__dirname, "../..");
const readSource = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

describe("Phase 2 Admin analytics fixes", () => {
  it("aligns monthly revenue and expenses by period key without shifting missing months", () => {
    const result = buildAdminFinanceChartData(
      [
        { month: "Sep", period: "2026-09", amount: 120000 },
        { month: "Nov", period: "2026-11", amount: 250000 },
      ],
      [
        { month: "Sep", period: "2026-09", amount: 50000 },
        { month: "Oct", period: "2026-10", amount: 40000 },
        { month: "Nov", period: "2026-11", amount: 90000 },
      ],
    );

    expect(result).toEqual([
      { time: "2026-09", revenue: 120000, expenses: 50000, profit: 70000 },
      { time: "2026-10", revenue: 0, expenses: 40000, profit: -40000 },
      { time: "2026-11", revenue: 250000, expenses: 90000, profit: 160000 },
    ]);
  });

  it("expands intermediate YYYY-MM gaps with explicit 0s when both series skip a month", () => {
    const result = buildAdminFinanceChartData(
      [
        { month: "Aug", period: "2026-08", amount: 1000 },
        { month: "Oct", period: "2026-10", amount: 3000 },
      ],
      [],
    );

    expect(result).toEqual([
      { time: "2026-08", revenue: 1000, expenses: 0, profit: 1000 },
      { time: "2026-09", revenue: 0, expenses: 0, profit: 0 },
      { time: "2026-10", revenue: 3000, expenses: 0, profit: 3000 },
    ]);
  });

  it("aligns sales orders and revenue by period key even when revenue arrives out of order or incomplete", () => {
    const result = buildAdminSalesChartData(
      [
        { month: "Aug", period: "2026-08", count: 4 },
        { month: "Sep", period: "2026-09", count: 0 },
        { month: "Oct", period: "2026-10", count: 7 },
      ],
      [
        { month: "Oct", period: "2026-10", amount: 85000 },
        { month: "Aug", period: "2026-08", amount: 32000 },
      ],
    );

    expect(result).toEqual([
      { time: "2026-08", orders: 4, revenue: 32000 },
      { time: "2026-09", orders: 0, revenue: 0 },
      { time: "2026-10", orders: 7, revenue: 85000 },
    ]);
  });

  it("updates Admin Total Revenue / Expenses header labels dynamically and renders empty state when no series is active", () => {
    const series = [
      { key: "revenue", name: "Revenue" },
      { key: "expenses", name: "Expenses" },
    ];
    const rows = [
      { revenue: 150000, expenses: 60000 },
      { revenue: 200000, expenses: 90000 },
    ];

    expect(resolveCustomHeaderMetric(series, series, "Total Revenue", "revenue")).toEqual({
      label: "Total Revenue",
      hasActiveSeries: true,
    });
    expect(computeCustomWindowTotal(rows, series, series, "sum", "revenue")).toBe(350000);

    // Revenue hidden -> label must switch to Expenses, never Revenue heading with Expenses figure
    expect(resolveCustomHeaderMetric(series, [series[1]], "Total Revenue", "revenue")).toEqual({
      label: "Expenses",
      hasActiveSeries: true,
    });
    expect(computeCustomWindowTotal(rows, series, [series[1]], "sum", "revenue")).toBe(150000);

    // No active series -> empty header & zero total
    expect(resolveCustomHeaderMetric(series, [], "Total Revenue", "revenue")).toEqual({
      label: "No Active Series",
      hasActiveSeries: false,
    });
    expect(computeCustomWindowTotal(rows, series, [], "sum", "revenue")).toBe(0);

    const adminSrc = readSource("app/admin/analytics/page.tsx");
    // CH-07: the overview tab draws fin.revenue through RevenueOverview (AupulensChart); only the finance tab keeps this explorer.
    expect(adminSrc).toContain("primaryMetricKey={activeTab === 'finance' ? 'revenue' : undefined}");
  });
});

describe("Phase 2 CRM fixes", () => {
  it("uses latest snapshot value across Day, Week, and Month buckets instead of summing cumulative snapshots", () => {
    const cumSeries = [{ key: "value" }];
    const rows = [
      { t: 1, value: 10000, total: 10000 },
      { t: 2, value: 25000, total: 25000 },
      { t: 3, value: 42000, total: 42000 },
      // Trailing calendar gap day filled up to today must not zero out ending cumulative snapshot
      { t: 4, value: 0, total: 0, __syntheticGap: true },
    ];

    expect(computeCustomWindowTotal(rows, cumSeries, cumSeries, "latest")).toBe(42000);

    // Week/Month bucketing in "latest" mode retains latest chronological snapshot (never sums daily snapshots)
    let weekBucket = computeCustomBucketRow(
      { date: "2026-11-02", value: 20 },
      cumSeries,
      undefined,
      Date.parse("2026-11-02T00:00:00Z"),
      "latest",
      Date.parse("2026-11-02T00:00:00Z"),
    );
    weekBucket = computeCustomBucketRow(
      { date: "2026-11-05", value: 42.5 },
      cumSeries,
      weekBucket,
      Date.parse("2026-11-02T00:00:00Z"),
      "latest",
      Date.parse("2026-11-05T00:00:00Z"),
    );
    // Out-of-order earlier day in the same week/month bucket must not overwrite newer snapshot
    weekBucket = computeCustomBucketRow(
      { date: "2026-11-03", value: 30 },
      cumSeries,
      weekBucket,
      Date.parse("2026-11-02T00:00:00Z"),
      "latest",
      Date.parse("2026-11-03T00:00:00Z"),
    );
    expect(weekBucket.value).toBe(42.5);
    expect(weekBucket.total).toBe(42.5);

    // Month buckets retain each month's ending value and compute ending snapshot for the window
    let octBucket = computeCustomBucketRow(
      { date: "2026-10-10", value: 15 },
      cumSeries,
      undefined,
      Date.parse("2026-10-01T00:00:00Z"),
      "latest",
      Date.parse("2026-10-10T00:00:00Z"),
    );
    octBucket = computeCustomBucketRow(
      { date: "2026-10-31", value: 28 },
      cumSeries,
      octBucket,
      Date.parse("2026-10-01T00:00:00Z"),
      "latest",
      Date.parse("2026-10-31T00:00:00Z"),
    );
    expect(octBucket.value).toBe(28);
    expect(computeCustomWindowTotal([octBucket, weekBucket], cumSeries, cumSeries, "latest")).toBe(42.5);

    // Normal "sum" aggregation remains cumulative across days inside a bucket
    let flowBucket = computeCustomBucketRow(
      { date: "2026-11-02", value: 100 },
      cumSeries,
      undefined,
      1,
      "sum",
    );
    flowBucket = computeCustomBucketRow({ date: "2026-11-03", value: 250 }, cumSeries, flowBucket, 1, "sum");
    expect(flowBucket.value).toBe(350);
    expect(flowBucket.total).toBe(350);

    expect(readSource("components/crm/RevenueTrendChart.tsx")).toContain('metricAggregation="latest"');
    const roiSrc = readSource("components/crm/CampaignROIChart.tsx");
    expect(roiSrc).toContain('metricAggregation="latest"');
    expect(roiSrc).toContain('valueSuffix="%"');
  });

  it("keeps SupportPerformanceChart throughput incoming and resolved tickets separate and updates header label when hidden", () => {
    const data = buildSupportExplorerData(
      [
        { date: "2026-11-01", value: 4, inflow: 6, outflow: 4, net: 2, tickets: 6, resolved: 4, avgResolutionTime: 30, Email: 4, Chat: 2 },
        { date: "2026-11-02", value: 3, inflow: 5, outflow: 3, net: 2, tickets: 5, resolved: 3, avgResolutionTime: 25, Email: 3, Chat: 2 },
      ],
      [{ channel: "Email", tickets: 7, time: 28 }, { channel: "Chat", tickets: 4, time: 27 }],
    );

    expect(data[0].inflow).toBe(6);
    expect(data[0].resolved).toBe(4);
    expect(data[0].Email).toBe(4);

    // Primary metric counts Incoming Tickets (11), never Incoming + Resolved (18)
    expect(resolveCustomHeaderMetric(SUPPORT_THROUGHPUT_SERIES, SUPPORT_THROUGHPUT_SERIES, "Incoming Tickets", "inflow")).toEqual({
      label: "Incoming Tickets",
      hasActiveSeries: true,
    });
    expect(
      computeCustomWindowTotal(data, SUPPORT_THROUGHPUT_SERIES, SUPPORT_THROUGHPUT_SERIES, "sum", "inflow"),
    ).toBe(11);

    // Hiding Incoming updates label to Resolved Tickets and counts only Resolved (7)
    expect(resolveCustomHeaderMetric(SUPPORT_THROUGHPUT_SERIES, [SUPPORT_THROUGHPUT_SERIES[1]], "Incoming Tickets", "inflow")).toEqual({
      label: "Resolved Tickets",
      hasActiveSeries: true,
    });
    expect(
      computeCustomWindowTotal(data, SUPPORT_THROUGHPUT_SERIES, [SUPPORT_THROUGHPUT_SERIES[1]], "sum", "inflow"),
    ).toBe(7);

    // Cash Flow label also follows active series cleanly
    const cashSeries = [
      { key: "inflow", name: "Inflow" },
      { key: "outflow", name: "Outflow" },
      { key: "net", name: "Net Flow" },
    ];
    expect(resolveCustomHeaderMetric(cashSeries, cashSeries.slice(1), "Cash Flow")).toEqual({
      label: "Outflow",
      hasActiveSeries: true,
    });
    expect(resolveCustomHeaderMetric(cashSeries, [cashSeries[2]], "Cash Flow")).toEqual({
      label: "Net Flow",
      hasActiveSeries: true,
    });
    expect(resolveCustomHeaderMetric(cashSeries, [], "Cash Flow")).toEqual({
      label: "No Active Series",
      hasActiveSeries: false,
    });
  });

  it("preserves per-channel ticket keys on SupportPerformanceChart fallback when timelineData is empty", () => {
    const fallback = buildSupportExplorerData(
      [],
      [
        { channel: "Email", tickets: 12, time: 20 },
        { channel: "Portal", tickets: 5, time: 45 },
      ],
      "2026-11-28",
    );

    expect(fallback).toEqual([
      {
        date: "2026-11-28",
        value: 17,
        inflow: 17,
        resolved: 0,
        Email: 12,
        Portal: 5,
      },
    ]);
    expect(buildSupportExplorerData([], [], "2026-11-28")).toEqual([]);
  });
});

describe("Phase 2 Manufacturing shipments & HR subtitle fixes", () => {
  it("formats monthly Shipments Dispatched as categorical monthly bars without fake daily zero-gaps", () => {
    const monthly = buildMonthlyShipmentsChartData([
      { month: "Nov", period: "2025-11", count: 8 },
      { month: "Dec", period: "2025-12", count: 14 },
      { month: "Jan", period: "2026-01", count: 5 },
    ]);

    expect(monthly).toEqual([
      { name: "Nov 2025", value: 8 },
      { name: "Dec 2025", value: 14 },
      { name: "Jan 2026", value: 5 },
    ]);

    const markup = renderToStaticMarkup(
      <CanonicalCategoricalChart
        title="Shipments Dispatched"
        data={monthly}
        xAxisKey="name"
        series={[{ key: "value", name: "Shipments", color: "#6CADF5", unit: " shipments" }]}
        defaultType="bar"
        stackBars={false}
        metricLabel="Shipments Dispatched"
      />,
    );
    expect(markup).toContain("Shipments Dispatched");
    expect(markup).toContain(">27<");
    expect(markup).toContain("Nov 2025");
    expect(markup).toContain("Jan 2026");

    const roiMarkup = renderToStaticMarkup(
      <AnalyticsExplorerChart
        data={[
          { date: "2026-11-01", value: 12.5 },
          { date: "2026-11-02", value: 42.5 },
        ]}
        metricLabel="ROI Percentage"
        metricAggregation="latest"
        currencyPrefix=""
        valueSuffix="%"
      />,
    );
    expect(roiMarkup).toContain(">42.5%<");

    const mfgSrc = readSource("app/manufacturing/reports/page.tsx");
    expect(mfgSrc).not.toContain("AnalyticsExplorerChart");
  });

  it("removes the misleading pagination subtitle from the HR department donut card", () => {
    const hrSrc = readSource("app/hr/dashboard/page.tsx");
    expect(hrSrc).not.toContain("Top 5 teams displayed by default with pagination.");
  });
});

