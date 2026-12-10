/**
 * CH-02..CH-05 (PRD §63.7) without a database: formatting (AC-CH-04a/b/c), business-calendar buckets
 * (AC-CH-03a), the registry rules (AC-CH-02a/c) and AupulensChart states (AC-CH-05a/b/e, static render).
 * Clicks, keyboard, screenshots and axe (AC-CH-05c/d) need a browser: Preview checks (CH-13).
 */
import React from "react";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { formatMetricValue, formatMoney, percentChange } from "@/lib/format/money";
import { formatBucketLabel } from "@/lib/format/date";
import { METRICS, METRIC_IDS } from "@/lib/analytics/metrics/registry";
import { batchSchema, fitGrain, makeBuckets, seriesQuerySchema, type ChartSeriesResponse } from "@/lib/analytics/metrics/contract";
import { AupulensChart, MetricKpi, assertStackable, chartRows, waterfallSteps } from "@/components/charts/AupulensChart";

const root = join(__dirname, "..", "..");
const read = (f: string) => readFileSync(join(root, f), "utf8");
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (n === "node_modules" || n.startsWith(".")) return [];
    return statSync(p).isDirectory() ? walk(p) : /\.(tsx?|jsx?)$/.test(n) ? [p] : [];
  });
}

describe("CH-04 money and date formatting", () => {
  it("AC-CH-04a: INR axis in lakh/crore, tooltip with full en-IN grouping", () => {
    expect(formatMoney(1_500_000, { style: "axis" })).toBe("15 L");
    expect(formatMoney(25_000_000, { style: "axis" })).toBe("2.5 Cr");
    expect(formatMoney(45_000, { style: "axis" })).toBe("45,000");
    expect(formatMoney(12_500_000, { style: "axis" })).toBe("1.25 Cr");
    expect(formatMoney(1_200_000_000, { style: "axis" })).toBe("120 Cr");
    expect(formatMoney(-1_500_000, { style: "axis" })).toBe("-15 L");
    expect(formatMoney(1234567)).toBe("12,34,567.00");
    expect(formatMoney(-0.07)).toBe("-0.07");
    expect(formatMoney(null)).toBe("--");
  });

  it("AC-CH-04b: the US pack gives $1.5M", () => {
    expect(formatMoney(1_500_000, { currency: "USD", style: "axis" })).toBe("$1.5M");
  });

  it("units, change badges and bucket labels", () => {
    expect(formatMetricValue(1.5, "ratio")).toBe("1.50x");
    expect(formatMetricValue(null, "ratio")).toBe("--");
    expect(formatMetricValue(12.34, "percent")).toBe("12.3%");
    expect(percentChange(120, 100)).toBe(20);
    expect(percentChange(5, 0)).toBeNull(); // AC-CH-05e
    expect(percentChange(-5, 10)).toBeNull(); // signs differ
    expect(formatBucketLabel("2026-12-04", "day")).toBe("4 Dec");
    expect(formatBucketLabel("2026-12-01", "month")).toBe("Dec 2026");
    expect(formatBucketLabel("2026-10-01", "quarter")).toBe("Q3 FY27");
    expect(formatBucketLabel("2027-01-01", "quarter")).toBe("Q4 FY27");
    expect(formatBucketLabel("2026-04-01", "quarter")).toBe("Q1 FY27");
    expect(formatBucketLabel("2026-05-01", "fy")).toBe("FY 2026-27");
  });

  it("AC-CH-04c: no compact notation with locale en and no en-US dates under app/ or components/", () => {
    const files = [...walk(join(root, "app")), ...walk(join(root, "components"))];
    const bad = files.filter((f) => {
      const s = readFileSync(f, "utf8");
      return /NumberFormat\(\s*["']en["'][^)]*notation:\s*["']compact/.test(s) || /toLocaleDateString\(\s*["']en-US["']/.test(s);
    });
    expect(bad).toEqual([]);
  });
});

describe("CH-03 contract and business-calendar buckets", () => {
  it("AC-CH-03a: 1 Jan to 31 Mar at day grain is 90 contiguous buckets", () => {
    const b = makeBuckets("2026-01-01", "2026-03-31", "day");
    expect(b).toHaveLength(90);
    for (let i = 1; i < b.length; i++) expect(Date.parse(b[i].from) - Date.parse(b[i - 1].to)).toBe(86_400_000);
  });

  it("weeks start Monday and are clipped; quarters and FY follow April–March; grain rises past 400 points", () => {
    expect(makeBuckets("2026-12-02", "2026-12-15", "week")).toEqual([
      { from: "2026-12-02", to: "2026-12-06" }, { from: "2026-12-07", to: "2026-12-13" }, { from: "2026-12-14", to: "2026-12-15" },
    ]);
    expect(makeBuckets("2026-02-15", "2026-05-10", "quarter")).toEqual([{ from: "2026-02-15", to: "2026-03-31" }, { from: "2026-04-01", to: "2026-05-10" }]);
    expect(makeBuckets("2026-02-15", "2026-05-10", "fy").map((r) => r.from)).toEqual(["2026-02-15", "2026-04-01"]);
    expect(fitGrain("2026-01-01", "2026-03-31", "day")).toBe("day");
    expect(fitGrain("2020-01-01", "2026-03-31", "day")).toBe("week"); // about 327 weeks
    expect(fitGrain("2010-01-01", "2026-03-31", "day")).toBe("month");
  });

  it("AC-CH-02a: requests only accept registry metrics and never a client tenant", () => {
    expect(seriesQuerySchema.safeParse({ metric: "fin.revenue", from: "2026-01-01", to: "2026-01-31" }).success).toBe(true);
    expect(seriesQuerySchema.safeParse({ metric: "fin.gross", from: "2026-01-01", to: "2026-01-31" }).success).toBe(false);
    expect(seriesQuerySchema.safeParse({ metric: "fin.revenue", from: "2026-01-01", to: "2026-01-31", tenantId: "x" }).success).toBe(false);
    expect(seriesQuerySchema.safeParse({ metric: "fin.revenue", from: "2026-02-30", to: "2026-03-01" }).success).toBe(false);
    expect(batchSchema.safeParse({ series: [] }).success).toBe(false);
    // The analytics routes are the only chart routes on the metrics layer; they parse with the registry enum.
    for (const f of ["app/api/analytics/v1/series/route.ts", "app/api/analytics/v1/batch/route.ts"]) expect(read(f)).toMatch(/Schema\.safeParse/);
  });
});

describe("CH-02 registry", () => {
  it("holds the 25 ids of §63.4.1, each with a label, unit and scope; ledger metrics name statement lines", () => {
    expect(METRIC_IDS).toHaveLength(25);
    for (const id of METRIC_IDS) {
      const d = METRICS[id];
      expect(d.id).toBe(id);
      expect(d.label.length).toBeGreaterThan(0);
      if (d.source === "ledger") expect(d.statementLine?.length, id).toBeGreaterThan(0);
      if (d.status === "planned") expect(d.ticket, id).toMatch(/^CH-\d+$/);
    }
  });

  it("AC-CH-02c: ledger words (Revenue, Expense, Profit, Income, Cash) label only ledger metrics", () => {
    for (const d of Object.values(METRICS)) {
      if (/revenue|expense|profit|income|cash/i.test(d.label)) expect(d.source, d.id).toBe("ledger");
    }
  });
});

const resp = (over: Partial<ChartSeriesResponse> = {}): ChartSeriesResponse => ({
  metric: "fin.revenue", label: "Revenue", unit: "INR", currency: "INR", grain: "month", timeZone: "Asia/Kolkata",
  buckets: [
    { start: "2026-10-01", end: "2026-10-31", value: 100, compare: 0, compareStart: "2026-09-01", compareEnd: "2026-09-30" },
    { start: "2026-11-01", end: "2026-11-30", value: 150, compare: 100, compareStart: "2026-10-01", compareEnd: "2026-10-31" },
  ],
  total: 250,
  stamp: { ledgerSeq: 3, computedAt: "2026-12-10T00:00:00Z", source: "ledger_store" },
  state: "ok",
  ...over,
});
const html = (el: React.ReactElement) => renderToStaticMarkup(el);

describe("CH-05 AupulensChart", () => {
  it("AC-CH-05a: renders each state", () => {
    expect(html(<AupulensChart kind="line" title="Revenue" loading />)).toContain("Revenue: loading");
    const err = html(<AupulensChart kind="line" title="Revenue" error="Couldn't load" onRetry={() => {}} />);
    expect(err).toMatch(/role="alert"/);
    expect(err).toContain("Retry");
    const empty = html(<AupulensChart kind="bar" title="Revenue" data={resp({ state: "empty", total: 0 })} emptyReason="No posted revenue in this period" emptyAction={{ label: "Create invoice", href: "/sales/invoices" }} />);
    expect(empty).toContain("No posted revenue in this period");
    expect(empty).toContain('href="/sales/invoices"');
    const partial = html(<AupulensChart kind="bar" title="Revenue" data={resp({ state: "partial", stamp: { ledgerSeq: 1, computedAt: "", source: "ledger_store", excluded: [{ reason: "unmapped_account", count: 2, amount: 1500 }] } })} />);
    expect(partial).toContain("2 unclassified account(s) totalling 1,500.00");
    const ok = html(<AupulensChart kind="grouped_bar" title="Revenue" data={resp()} showTable />);
    expect(ok).toMatch(/role="img" aria-label="Revenue, 1 Oct 2026 – 30 Nov 2026, total 250.00"/);
    expect(ok).toContain("Hide data"); // table open
    expect(ok).toContain("1 Nov 2026 – 30 Nov 2026");
  });

  it("AC-CH-05b: stacked_bar of separate metrics throws in development; a single metric's breakdown stacks", () => {
    expect(() => assertStackable([resp(), resp({ metric: "fin.expense", label: "Expenses" })])).toThrow(/stacked_bar/);
    expect(assertStackable([resp({ metric: "fin.opex_by_account", buckets: [{ start: "2026-11-01", end: "2026-11-30", value: 10, series: { Rent: 6, Power: 4 } }] })])).toBe(true);
  });

  it("rows, compare series in grey, waterfall steps from opening to closing cash", () => {
    const { rows, keys } = chartRows([resp(), resp({ metric: "fin.expense", label: "Expenses" })], true, "fin.expense");
    expect(rows.map((r) => r.label)).toEqual(["Oct 2026", "Nov 2026"]);
    expect(keys.map((k) => [k.key, k.asLine ?? false, k.compare ?? false])).toEqual([
      ["fin.revenue", false, false], ["fin.revenue:cmp", false, true], ["fin.expense", true, false], ["fin.expense:cmp", false, true],
    ]);
    expect(keys[1].color).toBe("#757575");
    const cf = resp({ metric: "fin.cash_flow", buckets: [
      { start: "2026-10-01", end: "2026-10-31", value: 30, series: { opening: 100, operating: 50, investing: -40, financing: 20, closing: 130 } },
      { start: "2026-11-01", end: "2026-11-30", value: -10, series: { opening: 130, operating: -10, investing: 0, financing: 0, closing: 120 } },
    ] });
    expect(waterfallSteps(cf).map((s) => [s.label, s.value, s.base, s.delta])).toEqual([
      ["Opening", 100, 0, 100], ["Operating", 40, 100, 40], ["Investing", -40, 100, 40], ["Financing", 20, 100, 20], ["Closing", 120, 0, 120],
    ]);
  });

  it("AC-CH-05e: KPI with prior 0 has no percentage badge; no data shows --; a change names its basis", () => {
    const zeroPrior = html(<MetricKpi response={resp({ buckets: [{ start: "2026-11-01", end: "2026-11-30", value: 50, compare: 0, compareStart: "2026-10-01", compareEnd: "2026-10-31" }] })} />);
    expect(zeroPrior).not.toMatch(/%/);
    expect(html(<MetricKpi response={resp({ state: "empty" })} />)).toContain(">--<");
    expect(html(<MetricKpi response={resp()} />)).toMatch(/\+50\.0% <\/span>vs Oct 2026/);
  });

  it("no gradients, glows or theme-store reads in the component (§63.5 Theme)", () => {
    const src = read("components/charts/AupulensChart.tsx");
    expect(src).not.toMatch(/linearGradient|radialGradient|drop-shadow|useThemeStore/);
  });
});
