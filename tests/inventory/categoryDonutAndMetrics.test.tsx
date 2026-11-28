import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { buildInventoryCategoryDonuts } from "@/lib/inventory/categoryDonut";
import { CanonicalDonutChart } from "@/components/charts/CanonicalDonutChart";
import { CanonicalCategoricalChart } from "@/components/charts/CanonicalCategoricalChart";

describe("Inventory category donut consistency & utilization avg metric", () => {
  it("assigns identical category colors across Quantity and Valuation donuts and preserves maxSlices=5 Others grouping", () => {
    const items = [
      { category: "Cleaning & Care", quantity: 22500, totalValue: 690500 },
      { category: "Packaging & Cases", quantity: 12000, totalValue: 1044000 },
      { category: "Contact Lenses", quantity: 9700, totalValue: 3028000 },
      { category: "Optical Lenses", quantity: 9100, totalValue: 5527500 },
      { category: "Optical Accessories", quantity: 7500, totalValue: 799500 },
      { category: "Eyewear Frames", quantity: 5700, totalValue: 4870000 },
      { category: "Sunglasses", quantity: 3050, totalValue: 3711400 },
    ];

    const { quantitySlices, valuationSlices } = buildInventoryCategoryDonuts(items);
    expect(quantitySlices).toHaveLength(7);
    expect(valuationSlices).toHaveLength(7);

    // Same category shares exact same color across both donuts
    const qtyColors = new Map(quantitySlices.map((s) => [s.name, s.color]));
    for (const s of valuationSlices) {
      expect(qtyColors.get(s.name)).toBe(s.color);
    }

    // With canonical maxSlices=5, top 4 categories render plus aggregated Others bucket
    const qtyHtml = renderToStaticMarkup(
      <CanonicalDonutChart data={quantitySlices} totalLabel="Total Units" currencyPrefix="" maxSlices={5} />,
    );
    const valHtml = renderToStaticMarkup(
      <CanonicalDonutChart data={valuationSlices} totalLabel="Total Valuation" currencyPrefix="₹" maxSlices={5} />,
    );
    expect(qtyHtml).toContain("Cleaning &amp; Care");
    expect(qtyHtml).toContain("Others");
    expect(valHtml).toContain("Optical Lenses");
    expect(valHtml).toContain("Others");
  });

  it("sums signed quantities/valuations before filtering positive-only donut slices", () => {
    const items = [
      { category: "Frames", quantity: 10, totalValue: 100.4 },
      { category: "Frames", quantity: -4, totalValue: -39.6 },
      { category: "Backordered", quantity: -5, totalValue: -500 },
    ];

    const { quantitySlices, valuationSlices } = buildInventoryCategoryDonuts(items);
    expect(quantitySlices).toHaveLength(1);
    expect(quantitySlices[0]).toMatchObject({ name: "Frames", value: 6 });
    expect(valuationSlices).toHaveLength(1);
    expect(valuationSlices[0]).toMatchObject({ name: "Frames", value: 61 });
  });

  it("computes mean instead of summed percentages when metricAggregation='avg'", () => {
    const html = renderToStaticMarkup(
      <CanonicalCategoricalChart
        title="Warehouse Utilization Overview"
        data={[
          { warehouse: "Pune", utilization: 79 },
          { warehouse: "Hyderabad", utilization: 65 },
          { warehouse: "Delhi", utilization: 79 },
          { warehouse: "Bengaluru", utilization: 71 },
          { warehouse: "Mumbai", utilization: 76 },
        ]}
        xAxisKey="warehouse"
        series={[{ key: "utilization", name: "Utilization", color: "#6CADF5", unit: "%" }]}
        defaultType="bar"
        metricLabel="Avg Utilization"
        metricAggregation="avg"
        unit="%"
      />,
    );

    expect(html).toContain("Avg Utilization");
    expect(html).toContain(">74 %<");
    expect(html).not.toContain("370 %");
  });
});
