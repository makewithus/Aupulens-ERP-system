/**
 * C-31: the Campaign ROI trend walks IST business days whatever the server timezone (Vercel runs in UTC).
 * Run under both TZ=UTC and TZ=Asia/Kolkata. Models are mocked.
 */
import { describe, it, expect, vi, afterEach } from "vitest";

const h = vi.hoisted(() => ({ campaigns: [] as any[], contracts: [] as any[] }));
const query = (rows: () => any[]) => ({ select: () => ({ lean: async () => rows() }) });
vi.mock("@/lib/db", () => ({ default: async () => {} }));
vi.mock("@/models/crm/Campaign", () => ({ default: { find: () => query(() => h.campaigns) } }));
vi.mock("@/models/crm/Contract", () => ({ default: { find: () => query(() => h.contracts) } }));

import { computeROITrend } from "@/lib/crm/campaignROITrend";

afterEach(() => vi.useRealTimers());

describe("computeROITrend business days (C-31)", () => {
  it("ends on today's IST date and counts each event on its IST day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-05T20:00:00Z")); // already 6 Jan, 01:30 in IST
    h.campaigns = [{ budget: 1000, start_date: new Date("2026-01-02T19:00:00Z") }]; // 3 Jan 00:30 IST
    h.contracts = [{ contract_value: 1500, start_date: new Date("2026-01-04T18:29:59Z") }]; // 4 Jan 23:59:59 IST
    const { points, latestRoiPercentage } = await computeROITrend("t1", 5);

    expect(points.map((p) => p.date)).toEqual(["2026-01-02", "2026-01-03", "2026-01-04", "2026-01-05", "2026-01-06"]);
    expect(points.map((p) => p.cumulativeBudget)).toEqual([0, 1000, 1000, 1000, 1000]);
    expect(points.map((p) => p.cumulativeRevenue)).toEqual([0, 0, 1500, 1500, 1500]);
    expect(latestRoiPercentage).toBe(50);
  });

  it("ignores events without a start date and handles a month boundary", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-01T06:00:00Z"));
    h.campaigns = [{ budget: 200, start_date: null }, { budget: 100, start_date: "2026-02-27T10:00:00Z" }];
    h.contracts = [];
    const { points } = await computeROITrend("t1", 3);
    expect(points.map((p) => [p.date, p.cumulativeBudget, p.roiPercentage])).toEqual([
      ["2026-02-27", 100, -100], ["2026-02-28", 100, -100], ["2026-03-01", 100, -100],
    ]);
  });
});
