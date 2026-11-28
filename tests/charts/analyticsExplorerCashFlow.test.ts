import { describe, it, expect } from "vitest";
import {
  resolveCustomSeries,
  isDerivedCashFlowSeries,
  computeCustomBucketRow,
  computeCustomWindowTotal,
} from "@/components/charts/AnalyticsExplorerChart";

describe("AnalyticsExplorerChart cash-flow calculation fixes", () => {
  it("infers Inflow, Outflow, and Net Flow for cash-flow data without breaking single-series callers", () => {
    const cashSeries = resolveCustomSeries([
      { date: "2026-11-12", value: 209712, inflow: 209712, outflow: 431000, net: -221288 },
    ]);
    expect(cashSeries.map((s) => s.key)).toEqual(["inflow", "outflow", "net"]);
    expect(isDerivedCashFlowSeries(cashSeries)).toBe(true);

    // Single-metric callers passing `inflow` alongside `value` (e.g. CRM ROI / Sales Revenue)
    const singleSeries = resolveCustomSeries(
      [{ date: "2026-11-12", value: 50000, inflow: 50000 }],
      undefined,
      "Cumulative Revenue",
    );
    expect(singleSeries).toEqual([
      { key: "value", name: "Cumulative Revenue", color: "#8AE06C" },
    ]);
    expect(isDerivedCashFlowSeries(singleSeries)).toBe(false);

    // Two-series non-net comparison (e.g. Sales quotation_to_order)
    const twoSeries = resolveCustomSeries([
      { date: "2026-11-12", value: 5, inflow: 5, outflow: 12 },
    ]);
    expect(twoSeries.map((s) => s.key)).toEqual(["inflow", "outflow"]);
    expect(isDerivedCashFlowSeries(twoSeries)).toBe(false);
  });

  it("does not double-count inflow + outflow + net when net is negative", () => {
    const cashSeries = resolveCustomSeries([
      { date: "2026-11-12", value: 209712, inflow: 209712, outflow: 431000, net: -221288 },
    ]);

    const row = computeCustomBucketRow(
      { date: "2026-11-12", value: 209712, inflow: 209712, outflow: 431000, net: -221288 },
      cashSeries,
      undefined,
      1000,
    );

    expect(row.inflow).toBe(209712);
    expect(row.outflow).toBe(431000);
    expect(row.net).toBe(-221288);
    expect(row.total).toBe(-221288);
    expect(row.navActivity).toBe(640712);
  });

  it("computes windowTotal from active inflow rather than 2x inflow across the window", () => {
    const cashSeries = resolveCustomSeries([
      { date: "2026-11-11", inflow: 100000, outflow: 40000, net: 60000 },
    ]);
    const rows = [
      computeCustomBucketRow({ date: "2026-11-11", inflow: 100000, outflow: 40000, net: 60000 }, cashSeries),
      computeCustomBucketRow({ date: "2026-11-12", inflow: 209712, outflow: 431000, net: -221288 }, cashSeries),
    ];

    expect(computeCustomWindowTotal(rows, cashSeries, cashSeries)).toBe(309712);
    expect(
      computeCustomWindowTotal(rows, cashSeries, cashSeries.filter((s) => s.key !== "inflow")),
    ).toBe(471000);
    expect(
      computeCustomWindowTotal(rows, cashSeries, cashSeries.filter((s) => s.key === "net")),
    ).toBe(-161288);
  });
});

