/**
 * Phase 3 Batch 3.2: chart states and legends, rendered to static markup (no DOM, no canvas drawing, no clicks).
 * Proves what each state shows and that legends are real toggle buttons; click behaviour itself is a Preview check.
 */
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, expect } from "vitest";
import { TradingLineChart } from "@/components/charts/TradingLineChart";
import { DailyBrickBarChart } from "@/components/charts/DailyBrickBarChart";
import { CanvasComposedChart } from "@/components/inventory/CanvasCharts";
import { DraggableVisualization } from "@/components/finance/DraggableVisualization";

const html = (el: React.ReactElement) => renderToStaticMarkup(el);
const tenDays = Array.from({ length: 10 }, (_, i) => ({ date: `2026-11-${String(i + 1).padStart(2, "0")}`, value: (i + 1) * 100 }));
const presetButton = (markup: string, label: string) => markup.match(new RegExp(`<button[^>]*>${label}</button>`))?.[0] ?? "";

describe.each([
  ["TradingLineChart", TradingLineChart],
  ["DailyBrickBarChart", DailyBrickBarChart],
] as const)("%s states", (_name, Chart) => {
  it("shows a loading state instead of the chart or the empty message", () => {
    const m = html(<Chart data={[]} loading isDark />);
    expect(m).toContain("Loading chart data...");
    expect(m).toMatch(/role="status" aria-busy="true"/);
    expect(m).not.toContain("No data for this period yet");
  });

  it("shows the error as an alert, never an empty or zero chart", () => {
    const m = html(<Chart data={tenDays} error="Couldn't load sales analytics" isDark={false} />);
    expect(m).toMatch(/role="alert"[^>]*>Couldn&#x27;t load sales analytics</);
    expect(m).not.toContain("No data for this period yet");
  });

  it("shows the empty message for no records (A-08: no zero-value days)", () => {
    const m = html(<Chart data={[]} emptyMessage="No posted revenue yet" />);
    expect(m).toContain("No posted revenue yet");
    // Nothing to range over: every preset except ALL is disabled.
    expect(presetButton(m, "7D")).toContain('disabled=""');
    expect(presetButton(m, "ALL")).not.toContain('disabled=""');
  });

  it("offers only presets the data reaches, and the group buttons only when opted in", () => {
    const m = html(<Chart data={tenDays} />);
    expect(presetButton(m, "7D")).not.toContain('disabled=""');
    expect(presetButton(m, "14D")).toContain('disabled=""');
    expect(m).not.toContain("Group:");
    const grouped = html(<Chart data={tenDays} flowTimeframes />);
    expect(grouped).toContain("Group:");
    for (const tf of ["D", "W", "M", "Q", "Y"]) expect(grouped).toMatch(new RegExp(`aria-pressed="false"[^>]*>${tf}</button>`));
  });
});

describe("clickable legends (Batch 3.2)", () => {
  it("CanvasComposedChart lists every series as a pressed toggle button", () => {
    const m = html(
      <CanvasComposedChart
        data={[{ m: "Oct", a: 1, b: 2, c: 3 }]}
        xAxisKey="m"
        barSeries={[{ key: "a", name: "Receipts", color: "#7c3aed" }, { key: "b", name: "Issues", color: "#ef4444" }]}
        lineSeries={{ key: "c", name: "Net", color: "#f59e0b" }}
      />,
    );
    for (const name of ["Receipts", "Issues", "Net"]) {
      expect(m).toMatch(new RegExp(`<button type="button" aria-pressed="true" title="Hide ${name}"`));
    }
  });

  it("DraggableVisualization shows a series picker for several series, with the first plotted", () => {
    const keys = [
      { key: "amount", name: "Amount (₹)", color: "#7c3aed" },
      { key: "count", name: "Count", color: "#10b981" },
    ];
    const m = html(<DraggableVisualization isOpen onClose={() => {}} data={tenDays.map((d) => ({ ...d, amount: d.value, count: 1 }))} title="Payables" dataKeys={keys} />);
    expect(m).toMatch(/aria-pressed="true" title="Showing Amount \(₹\)"/);
    expect(m).toMatch(/aria-pressed="false" title="Show Count"/);
    const single = html(<DraggableVisualization isOpen onClose={() => {}} data={tenDays} title="Orders" dataKeys={[keys[1]]} />);
    expect(single).not.toContain("Chart legend");
  });
});
