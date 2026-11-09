/**
 * P1-01B (C-01..C-06): production charts draw only real records. These tests pin the shared line chart's exact-data path
 * (own dates, own values, zeros kept, no padding), the Campaign ROI data source (D-02), and a source scan so no production
 * screen calls a data generator again. The generators remain only for the labelled demo page. Mocked: no database, no network.
 */
import { describe, it, expect } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { toChartPoints, periodStatsOf } from "@/components/charts/TradingLineChart";
import { ROI_TREND_ENDPOINT, roiPointsWithBudget } from "@/components/crm/CampaignROIChart";

const root = process.cwd();
const read = (p: string) => readFileSync(join(root, p), "utf8");
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(f) ? [p] : [];
  });
const posix = (p: string) => p.split("\\").join("/");

describe("shared line chart draws only real points (C-04, C-05, C-06)", () => {
  it("defaults to exact data", () => {
    expect(read("components/charts/TradingLineChart.tsx")).toMatch(/exactData = true,/);
  });

  it("keeps sparse records at their own dates and values, with no padding", () => {
    const monthly = [
      { date: "2026-01-01", value: 1200 },
      { date: "2026-02-01", value: 0 },
      { date: "2026-03-01", value: 4500 },
    ];
    const points = toChartPoints(monthly, true, "value", "date");
    expect(points.map((p) => [p.date, p.value])).toEqual([["2026-01-01", 1200], ["2026-02-01", 0], ["2026-03-01", 4500]]);
  });

  it("keeps a zero first value as zero (no 50,000 baseline) and adds no history for 28+ points", () => {
    const daily = Array.from({ length: 90 }, (_, i) => ({ date: `2026-08-${String((i % 28) + 1).padStart(2, "0")}`, quantity: i === 0 ? 0 : i }));
    const points = toChartPoints(daily, true, "quantity", "date");
    expect(points).toHaveLength(90);
    expect(points[0].value).toBe(0);
    expect(points.every((p, i) => p.value === daily[i].quantity && p.date === daily[i].date)).toBe(true);
  });

  it("draws a single record as one point and an empty series as nothing", () => {
    expect(toChartPoints([{ date: "2026-05-04", value: 7 }], true, "value", "date")).toHaveLength(1);
    expect(toChartPoints([], true, "value", "date")).toEqual([]);
    expect(toChartPoints(undefined, true, "value", "date")).toEqual([]);
  });

  it("accepts Date objects and keeps the calendar date", () => {
    const [p] = toChartPoints([{ when: new Date("2026-04-15T00:00:00Z"), amount: 10 }], true, "amount", "when");
    expect(p.date).toBe("2026-04-15");
    expect(p.value).toBe(10);
  });

  it("computes stats over real points only", () => {
    const points = toChartPoints([{ date: "a", value: 0 }, { date: "b", value: 30 }, { date: "c", value: 60 }], true, "value", "date");
    expect(periodStatsOf(points)).toEqual({ total: 90, avg: 30, peak: 60 });
    expect(periodStatsOf([])).toEqual({ total: 0, avg: 0, peak: 0 });
  });

  it("demo padding still exists only behind an explicit opt-out", () => {
    expect(toChartPoints([], false, "value", "date").length).toBeGreaterThan(0);
  });
});

describe("Campaign ROI uses the real trend endpoint (C-01, D-02)", () => {
  it("points at /api/crm/reports/roi-trend, which exists, and never the missing campaign-roi route", () => {
    expect(ROI_TREND_ENDPOINT).toBe("/api/crm/reports/roi-trend");
    expect(existsSync(join(root, "app/api/crm/reports/roi-trend/route.ts"))).toBe(true);
    expect(read("components/crm/CampaignROIChart.tsx")).not.toMatch(/campaign-roi/);
  });

  it("leaves the three /api/crm/reports/roi snapshot consumers on their original endpoint", () => {
    expect(read("app/crm/campaigns/dashboard/page.tsx")).toContain('fetch("/api/crm/reports/roi")');
    expect(read("app/crm/campaigns/page.tsx")).toContain('fetch("/api/crm/reports/roi", { method: "POST" })');
    expect(read("app/crm/campaigns/[id]/page.tsx")).toContain("/api/crm/reports/roi?campaign_id=");
  });

  it("starts at the first budgeted day and keeps real values, including zero and negative ROI", () => {
    const pts = [
      { date: "2026-01-01", cumulativeBudget: 0, cumulativeRevenue: 0, roiPercentage: 0 },
      { date: "2026-01-02", cumulativeBudget: 1000, cumulativeRevenue: 0, roiPercentage: -100 },
      { date: "2026-01-03", cumulativeBudget: 1000, cumulativeRevenue: 1000, roiPercentage: 0 },
      { date: "2026-01-04", cumulativeBudget: 1000, cumulativeRevenue: 1500, roiPercentage: 50 },
    ];
    expect(roiPointsWithBudget(pts).map((p) => [p.date, p.roiPercentage])).toEqual([["2026-01-02", -100], ["2026-01-03", 0], ["2026-01-04", 50]]);
  });

  it("returns nothing when no campaign has a budget, so the chart shows its empty state", () => {
    expect(roiPointsWithBudget([{ date: "2026-01-01", cumulativeBudget: 0, cumulativeRevenue: 0, roiPercentage: 0 }])).toEqual([]);
    expect(roiPointsWithBudget([])).toEqual([]);
  });
});

describe("no production screen generates chart data (C-01..C-03)", () => {
  // Generator definitions live in components/charts; the demo page is labelled; these files have no importers (checked below).
  const ALLOWED_PREFIXES = ["components/charts/", "app/charts-demo/"];
  const UNUSED = ["components/admin/Analytics.tsx", "components/crm/ModuleRegistrationsChart.tsx", "components/crm/IntegrationPipelinesChart.tsx"];
  const FORBIDDEN: [string, RegExp][] = [
    ["generate730HistoricalData", /generate730HistoricalData\s*\(/],
    ["generate365DailyData", /generate365DailyData\s*\(/],
    ["generateZeroHistoricalData", /generateZeroHistoricalData\s*\(/],
    ["generateZeroDailyData", /generateZeroDailyData\s*\(/],
    ["expandSparseToDailyTimeline", /expandSparseToDailyTimeline\s*\(/],
    ["generate730RoiData", /generate730RoiData/],
    ["seedDemonstration prop", /seedDemonstration\s*=/],
    ["exactData={false}", /exactData=\{false\}/],
  ];
  const files = [...walk(join(root, "app")), ...walk(join(root, "components"))].map((f) => posix(f).slice(posix(root).length + 1));
  const production = files.filter((f) => !f.startsWith("app/api/") && !ALLOWED_PREFIXES.some((p) => f.startsWith(p)) && !UNUSED.includes(f));

  it("finds no generator calls, seeded demo bars or exactData={false} outside the demo page", () => {
    const hits = production.flatMap((f) => {
      const src = readFileSync(join(root, f), "utf8");
      return FORBIDDEN.filter(([, rx]) => rx.test(src)).map(([name]) => `${f}: ${name}`);
    });
    expect(hits).toEqual([]);
  });

  it("keeps the allowlisted unused chart files unused, so the allowlist can't hide a real screen", () => {
    for (const unused of UNUSED) {
      const name = unused.split("/").pop()!.replace(/\.tsx$/, "");
      const importers = files.filter((f) => f !== unused && new RegExp(`from ['"][^'"]*/${name}['"]`).test(readFileSync(join(root, f), "utf8")));
      expect(importers, unused).toEqual([]);
    }
  });

  it("has no inline synthesis left in the pipeline and ROI charts", () => {
    for (const f of ["components/crm/PipelineTrendChart.tsx", "components/crm/CampaignROIChart.tsx"]) {
      expect(read(f), f).not.toMatch(/Math\.(sin|random)\(/);
    }
  });

  it("labels the demo page as demo data", () => {
    expect(read("app/charts-demo/page.tsx")).toMatch(/Demo Data/);
  });
});
