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
import { axisLabel, bucketFlowSeries, historySpanDays, nearestIndex, pointDateMs, presetAvailable, presetStartIndex, timeFractions, timeSlots } from "@/lib/charts/timeRange";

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

describe("calendar presets and opt-in flow grouping (Phase 3 Batch 3.1, A-06)", () => {
  const day = (date: string, value = 1) => ({ date, value });

  it("reads ISO days, ISO months, month labels with a year and Date objects as calendar dates", () => {
    expect(pointDateMs("2026-11-15")).toBe(Date.UTC(2026, 10, 15));
    expect(pointDateMs("2026-11-15T23:30:00.000Z")).toBe(Date.UTC(2026, 10, 15));
    expect(pointDateMs("2026-11")).toBe(Date.UTC(2026, 10, 1));
    expect(pointDateMs("Nov 2026")).toBe(Date.UTC(2026, 10, 1));
    expect(pointDateMs(new Date(Date.UTC(2026, 0, 2)))).toBe(Date.UTC(2026, 0, 2));
    expect(pointDateMs("Nov")).toBeNull();
    expect(pointDateMs("Day 3")).toBeNull();
  });

  it("selects the last N calendar days, not the last N points", () => {
    const sparse = [day("2026-10-01"), day("2026-11-01"), day("2026-11-10"), day("2026-11-14"), day("2026-11-15")];
    expect(presetStartIndex(sparse, 7)).toBe(2); // 9 Nov .. 15 Nov
    expect(presetStartIndex(sparse, 30)).toBe(1); // 17 Oct .. 15 Nov
    const monthly = ["Jun 2026", "Jul 2026", "Aug 2026", "Sep 2026", "Oct 2026", "Nov 2026"].map((m) => day(m));
    expect(presetStartIndex(monthly, 7)).toBe(5); // 7D on monthly data = the last month only, not 7 months
    expect(presetStartIndex(monthly, 90)).toBe(3); // 3 Aug .. 1 Nov: Sep, Oct, Nov
  });

  it("falls back to the old point count when dates can't be read", () => {
    const names = ["Sep", "Oct", "Nov"].map((m) => day(m));
    expect(presetStartIndex(names, 2)).toBe(1);
    expect(historySpanDays(names)).toBeNull();
    expect(presetAvailable(365, "1Y", null)).toBe(true);
  });

  it("disables presets longer than the real history, except ALL", () => {
    const span = historySpanDays([day("2026-10-17"), day("2026-11-15")]);
    expect(span).toBe(30);
    expect(presetAvailable(30, "30D", span)).toBe(true);
    expect(presetAvailable(90, "90D", span)).toBe(false);
    expect(presetAvailable(730, "ALL", span)).toBe(true);
  });

  it("sums a flow series per week (Monday start), month, quarter and year, keeping the total and inventing no empty periods", () => {
    const pts = [day("2026-01-04", 10), day("2026-01-05", 20), day("2026-01-11", 5), day("2026-03-31", 7), day("2026-04-01", 3), day("2027-02-01", 0)];
    const total = pts.reduce((a, p) => a + p.value, 0);
    const weeks = bucketFlowSeries(pts, "W")!;
    expect(weeks.slice(0, 2).map((b) => [b.date, b.value])).toEqual([["2025-12-29", 10], ["2026-01-05", 25]]);
    expect(bucketFlowSeries(pts, "M")!.map((b) => [b.label, b.value])).toEqual([["Jan 2026", 35], ["Mar 2026", 7], ["Apr 2026", 3], ["Feb 2027", 0]]);
    expect(bucketFlowSeries(pts, "Q")!.map((b) => [b.label, b.value])).toEqual([["Q1 2026", 42], ["Q2 2026", 3], ["Q1 2027", 0]]);
    expect(bucketFlowSeries(pts, "Y")!.map((b) => [b.label, b.value])).toEqual([["2026", 45], ["2027", 0]]);
    for (const tf of ["D", "W", "M", "Q", "Y"] as const) {
      expect(bucketFlowSeries(pts, tf)!.reduce((a, b) => a + b.value, 0), tf).toBe(total);
    }
    expect(bucketFlowSeries([day("Nov", 1)], "M")).toBeNull();
  });

  it("keeps grouping opt-in, and only on flow series (never balances)", () => {
    // Every screen that passes flowTimeframes, with the flow it groups. Add a screen here only after checking its series is a flow.
    // CH-06 (2026-12-10): /finance/analytics moved to AupulensChart on the metrics layer (server buckets), so no screen groups on the client today.
    const FLOW_SCREENS: string[] = [];
    const users = [...walk(join(root, "app")), ...walk(join(root, "components"))]
      .map((f) => posix(f).slice(posix(root).length + 1))
      .filter((f) => !f.startsWith("components/charts/") && /\bflowTimeframes\b/.test(read(f)));
    expect(users).toEqual(FLOW_SCREENS);
    expect(read("components/charts/TradingLineChart.tsx")).toMatch(/flowTimeframes = false/);
    expect(read("components/charts/DailyBrickBarChart.tsx")).toMatch(/flowTimeframes = false/);
  });
});

describe("analytics data and labels (Phase 3 Batch 3.1, A-02, A-05)", () => {
  it("admin analytics plots one field per tab and never falls through to another metric on a zero (A-02)", () => {
    const src = read("app/admin/analytics/page.tsx");
    expect(src).not.toMatch(/p\.revenue \|\| p\.level/);
    expect(src).toMatch(/TAB_VALUE_KEY\[activeTab\]/);
  });

  it("finance analytics names its monthly bars for what they are: gross revenue (A-05)", () => {
    const src = read("app/finance/analytics/page.tsx");
    expect(src).not.toMatch(/Monthly Net Revenue/);
    expect(read("app/api/finance/summary/route.ts")).toMatch(/value: item\.revenue/);
  });
});

describe("time-proportional axis and year labels (Phase 3 Batch 3.2)", () => {
  const day = (date: string) => ({ date, value: 1 });

  it("places points by date, so a missing stretch leaves a proportional gap", () => {
    // 1, 2, 3 Nov then nothing until 11 Nov: the last gap is 8 days of a 10-day span.
    expect(timeFractions([day("2026-11-01"), day("2026-11-02"), day("2026-11-03"), day("2026-11-11")])).toEqual([0, 0.1, 0.2, 1]);
  });

  it("spaces monthly points across years by their real dates", () => {
    const f = timeFractions([day("Nov 2025"), day("Dec 2025"), day("Jan 2026"), day("Jun 2026")])!;
    expect(f[0]).toBe(0);
    expect(f[3]).toBe(1);
    expect(f[1]).toBeCloseTo(30 / 212, 6); // 30 days of the 212-day span
    expect(f[3] - f[2]).toBeGreaterThan(4 * (f[2] - f[1])); // Jan -> Jun is ~5 months wide
  });

  it("falls back to even spacing for unreadable, unsorted, single or same-date points", () => {
    expect(timeFractions([day("Oct"), day("Nov")])).toBeNull();
    expect(timeFractions([day("2026-11-02"), day("2026-11-01")])).toBeNull();
    expect(timeFractions([day("2026-11-01")])).toBeNull();
    expect(timeFractions([day("2026-11-01"), day("2026-11-01")])).toBeNull();
    expect(timeSlots([day("Oct"), day("Nov"), day("Dec")])).toEqual({ slot: [0, 1, 2], slots: 3 });
  });

  it("gives bars one slot per day, with empty slots for missing days", () => {
    expect(timeSlots([day("2026-11-01"), day("2026-11-02"), day("2026-11-05")])).toEqual({ slot: [0, 1, 4], slots: 5 });
  });

  it("finds the hovered point by position, not by index", () => {
    const f = [0, 0.1, 0.2, 1];
    expect(nearestIndex(f, 0.55)).toBe(2); // even spacing would pick index 2 of 4 by ratio too, so also check the far end:
    expect(nearestIndex(f, 0.65)).toBe(3); // by index (0.65 * 3 = 1.95 -> 2) the old mapping picked the wrong point
  });

  it("labels months with the year when the range crosses a year, and days when it is short", () => {
    expect(axisLabel("2025-12-01", "2025-11-01", "2026-06-01", "x")).toBe("Dec 2025");
    expect(axisLabel("2026-01-01", "2025-11-01", "2026-06-01", "x")).toBe("Jan 2026");
    expect(axisLabel("2026-03-01", "2026-01-01", "2026-11-01", "x")).toBe("Mar");
    expect(axisLabel("2026-11-15", "2026-11-01", "2026-11-30", "x")).toBe("15 Nov");
    expect(axisLabel("2027-01-02", "2026-12-20", "2027-01-10", "x")).toBe("2 Jan 2027");
    expect(axisLabel("Nov", "Oct", "Nov", "Nov")).toBe("Nov");
  });
});

