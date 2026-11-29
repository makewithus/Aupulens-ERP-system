import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import {
  CanonicalCategoricalChart,
  computeVisibleTickIndices,
  resolveCanonicalChartStackConfig,
  resolveCategoricalLineStroke,
} from "@/components/charts/CanonicalCategoricalChart";

const SERIES = [
  { key: "totalItems", name: "Total SKUs", color: "#3b82f6" },
  { key: "totalQuantity", name: "Total Quantity", color: "#10b981", unit: "Units" },
  { key: "totalValue", name: "Valuation", color: "#eab308", unit: "K" },
];

describe("CanonicalCategoricalChart negative balance & shared consumer regression tests", () => {
  it("preserves exact legacy behavior for positive-only stacked charts (HR, Finance, Mfg, Admin, CRM)", () => {
    const config = resolveCanonicalChartStackConfig(
      [
        { warehouse: "Dept A", totalItems: 5, totalQuantity: 20, totalValue: 40 },
        { warehouse: "Dept B", totalItems: 0, totalQuantity: 10, totalValue: 15 },
      ],
      SERIES,
      true,
    );

    expect(config).toEqual({
      hasNegative: false,
      stackOffset: "none",
      areaBaseValue: undefined,
      seriesStackId: "s",
      showZeroReferenceLine: false,
    });
  });

  it("enables zero baseline and reference line without altering seriesStackId on unstacked negative charts", () => {
    const config = resolveCanonicalChartStackConfig(
      [{ warehouse: "Pune Depot", totalItems: 1, totalQuantity: -5, totalValue: -5 }],
      SERIES,
      false,
    );

    expect(config).toEqual({
      hasNegative: true,
      stackOffset: "none",
      areaBaseValue: 0,
      seriesStackId: undefined,
      showZeroReferenceLine: true,
    });
  });

  it("uses stackOffset='sign' and baseValue=0 when stackBars=true has mixed positive and negative balances", () => {
    const config = resolveCanonicalChartStackConfig(
      [
        { warehouse: "Pune Depot", totalItems: 2, totalQuantity: 10, totalValue: 1 },
        { warehouse: "Mumbai Hub", totalItems: 1, totalQuantity: -4, totalValue: -1 },
      ],
      SERIES,
      true,
    );

    expect(config).toEqual({
      hasNegative: true,
      stackOffset: "sign",
      areaBaseValue: 0,
      seriesStackId: "s",
      showZeroReferenceLine: true,
    });
  });

  it("handles null, missing, and zero values without triggering negative mode", () => {
    const config = resolveCanonicalChartStackConfig(
      [{ warehouse: "Empty Depot", totalItems: 0, totalQuantity: null, totalValue: undefined }],
      SERIES,
      true,
    );

    expect(config.hasNegative).toBe(false);
    expect(config.stackOffset).toBe("none");
    expect(config.showZeroReferenceLine).toBe(false);
  });

  it("renders bar and area modes with negative values, loading, error, and empty states safely", () => {
    const mixedData = [
      { warehouse: "Pune Depot", totalItems: 2, totalQuantity: 10, totalValue: 1 },
      { warehouse: "Mumbai Hub", totalItems: 1, totalQuantity: -4, totalValue: -1 },
    ];

    const barHtml = renderToStaticMarkup(
      <CanonicalCategoricalChart
        title="Stock Levels by Warehouse"
        data={mixedData}
        series={SERIES}
        xAxisKey="warehouse"
        defaultType="bar"
        stackBars={false}
        metricLabel="Stock Total"
      />,
    );
    expect(barHtml).toContain("Stock Levels by Warehouse");
    expect(barHtml).toContain("Stock Total");
    // Window total across all 3 active series = (2 + 10 + 1) + (1 - 4 - 1) = 9
    expect(barHtml).toContain(">9<");

    const areaHtml = renderToStaticMarkup(
      <CanonicalCategoricalChart
        title="Stock Levels by Warehouse"
        data={[{ warehouse: "Main Warehouse", totalItems: 1, totalQuantity: -5, totalValue: -5 }]}
        series={SERIES}
        xAxisKey="warehouse"
        defaultType="area"
        stackBars={false}
        metricLabel="Stock Total"
      />,
    );
    expect(areaHtml).toContain("Stock Levels by Warehouse");
    // 1 + (-5) + (-5) = -9 signed total
    expect(areaHtml).toContain(">-9<");

    const loadingHtml = renderToStaticMarkup(
      <CanonicalCategoricalChart title="Loading" data={[]} series={SERIES} xAxisKey="warehouse" loading />,
    );
    expect(loadingHtml).not.toContain("No inventory data");

    const errorHtml = renderToStaticMarkup(
      <CanonicalCategoricalChart title="Err" data={[]} series={SERIES} xAxisKey="warehouse" error="API failure" />,
    );
    expect(errorHtml).toContain("API failure");

    const emptyHtml = renderToStaticMarkup(
      <CanonicalCategoricalChart
        title="Empty"
        data={[]}
        series={SERIES}
        xAxisKey="warehouse"
        emptyMessage="No inventory data"
      />,
    );
    expect(emptyHtml).toContain("No inventory data");
  });

  it("shows all categorical X-axis ticks when width allows instead of capping at 5", () => {
    // 5 or 6 warehouses on desktop (~1050px) -> every warehouse bar receives a centered tick label
    expect(Array.from(computeVisibleTickIndices(5, 1050))).toEqual([0, 1, 2, 3, 4]);
    expect(Array.from(computeVisibleTickIndices(6, 1050))).toEqual([0, 1, 2, 3, 4, 5]);
    // 10 top items on full-width chart (~1100px) -> all 10 SKUs receive ticks
    expect(Array.from(computeVisibleTickIndices(10, 1100))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    // Narrow 2-column card (~560px) with 5 bars still shows all 5 ticks cleanly
    expect(Array.from(computeVisibleTickIndices(5, 560))).toEqual([0, 1, 2, 3, 4]);
  });

  it("uses pure white/gray line for single series and distinct series colors for multi-series line charts", () => {
    expect(resolveCategoricalLineStroke("#6CADF5", 1)).toBe("var(--foreground)");
    expect(resolveCategoricalLineStroke("#6CADF5", 2)).toBe("#6CADF5");
    expect(resolveCategoricalLineStroke("#F1DF38", 2)).toBe("#F1DF38");
    const explorerSrc = readFileSync(join(process.cwd(), "components/charts/AnalyticsExplorerChart.tsx"), "utf8");
    const lineSection = explorerSrc.slice(
      explorerSrc.indexOf('{type === "line" &&'),
      explorerSrc.indexOf("</ComposedChart>"),
    );
    expect(lineSection).toContain('stroke="var(--foreground)"');
    expect(lineSection).toContain("isCustomData && stacked.length > 1");
    expect(lineSection).toContain("stroke={m.color}");
  });
});

