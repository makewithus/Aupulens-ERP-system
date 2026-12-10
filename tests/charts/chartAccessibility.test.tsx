/**
 * CH-13: the parts of AC-CH-05c/d that can be checked without a browser, for every AupulensChart kind:
 * no gradient elements in the markup (AC-CH-05c "linearGradient count = 0"), a labelled role="img" region,
 * a real data table with column and row headers, and the table toggle as a keyboard-reachable <button>.
 * A server render has no measured width, so the plot SVG itself is not drawn here: gradients are also refused in
 * the component source (metricsFoundation "no gradients"). Screenshots at 360/768/1440 px and an axe-core run stay a manual Preview check (no Playwright/axe installed).
 */
import { describe, expect, it } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AupulensChart, type ChartKind } from "@/components/charts/AupulensChart";
import type { ChartSeriesResponse } from "@/lib/analytics/metrics/contract";

const resp = (over: Partial<ChartSeriesResponse> = {}): ChartSeriesResponse => ({
  metric: "fin.revenue", label: "Revenue", unit: "INR", currency: "INR", grain: "month", timeZone: "Asia/Kolkata",
  buckets: [
    { start: "2026-10-01", end: "2026-10-31", value: 100, series: { opening: 50, operating: 60, investing: -10, financing: 0, closing: 100 } },
    { start: "2026-11-01", end: "2026-11-30", value: 150, series: { opening: 100, operating: 70, investing: -20, financing: 0, closing: 150 } },
  ],
  total: 250,
  stamp: { ledgerSeq: 1, computedAt: "2026-12-10T00:00:00Z", source: "ledger_store" },
  state: "ok",
  ...over,
});

const KINDS: ChartKind[] = ["line", "area", "bar", "grouped_bar", "stacked_bar", "bar_line", "donut", "ageing_bar", "waterfall"];

describe("CH-13: AupulensChart markup for every kind (AC-CH-05c/d, browser-free part)", () => {
  for (const kind of KINDS) {
    it(`${kind}: no gradients, labelled image region, data table with headers, button toggle`, () => {
      const out = renderToStaticMarkup(<AupulensChart kind={kind} title="Revenue" data={resp()} showTable />);
      expect(out).not.toMatch(/<(linearGradient|radialGradient)\b/i);
      expect(out).not.toMatch(/drop-shadow|box-shadow/i);
      expect(out).toMatch(/role="img" aria-label="Revenue, [^"]+"/);
      expect(out).toMatch(/<table[\s>]/);
      expect(out).toMatch(/<th scope="col"[^>]*>Period<\/th>/);
      expect(out).toMatch(/<th scope="row"/);
      expect(out).toMatch(/<button[^>]*>[^<]*Hide data/);
    });
  }
});
