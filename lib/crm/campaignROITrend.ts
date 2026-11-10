/**
 * Day-wise Campaign ROI trend — tracks how ROI evolves over time (cumulative
 * committed budget vs. cumulative attributed revenue, by day) instead of a
 * single all-time snapshot. Same real revenue source as roiEngine.ts
 * (CrmContract.contract_value for realized contracts linked to a campaign),
 * just walked day-by-day so the CRM Reports chart can plot a real trend line.
 */
import dbConnect from "@/lib/db";
import CrmCampaign from "@/models/crm/Campaign";
import CrmContract from "@/models/crm/Contract";
import { businessDate } from "@/lib/accounting/reportDate";

const REALIZED_CONTRACT_STATUSES = ["Active", "Renewal Due", "Expiring", "Renewed"];

export interface RoiTrendPoint {
  date: string; // yyyy-MM-dd
  cumulativeBudget: number;
  cumulativeRevenue: number;
  roiPercentage: number;
}

export interface RoiTrendResult {
  points: RoiTrendPoint[];
  latestRoiPercentage: number;
}

export async function computeROITrend(tenantId: string, days = 365): Promise<RoiTrendResult> {
  await dbConnect();

  // Days are IST business days (C-31): the server runs in UTC on Vercel.
  const DAY_MS = 86_400_000;
  const firstDayMs = Date.parse(`${businessDate(new Date())}T00:00:00Z`) - (days - 1) * DAY_MS;

  const [campaigns, contracts] = await Promise.all([
    CrmCampaign.find({ tenantId }).select("budget start_date").lean(),
    CrmContract.find({
      tenantId,
      campaign_id: { $exists: true, $ne: null },
      status: { $in: REALIZED_CONTRACT_STATUSES },
    }).select("contract_value start_date").lean(),
  ]);

  // Sort once, then walk forward with running totals instead of re-filtering
  // the full array for every day (O(n log n + days) instead of O(days * n)).
  // YYYY-MM-DD strings compare in date order.
  const toEvents = (rows: any[], amountOf: (r: any) => number) =>
    rows
      .map((r) => ({ day: businessDate(r.start_date), amount: amountOf(r) || 0 }))
      .filter((e): e is { day: string; amount: number } => e.day !== null)
      .sort((a, b) => a.day.localeCompare(b.day));
  const budgetEvents = toEvents(campaigns, (c) => c.budget);
  const revenueEvents = toEvents(contracts, (c) => c.contract_value);

  const points: RoiTrendPoint[] = [];
  let cumulativeBudget = 0;
  let cumulativeRevenue = 0;
  let budgetIdx = 0;
  let revenueIdx = 0;

  for (let i = 0; i < days; i++) {
    // Calendar arithmetic on a date-only value at UTC midnight, not a time-zone conversion.
    const day = new Date(firstDayMs + i * DAY_MS).toISOString().slice(0, 10);

    while (budgetIdx < budgetEvents.length && budgetEvents[budgetIdx].day <= day) {
      cumulativeBudget += budgetEvents[budgetIdx].amount;
      budgetIdx++;
    }
    while (revenueIdx < revenueEvents.length && revenueEvents[revenueIdx].day <= day) {
      cumulativeRevenue += revenueEvents[revenueIdx].amount;
      revenueIdx++;
    }

    const roiPercentage = cumulativeBudget > 0 ? ((cumulativeRevenue - cumulativeBudget) / cumulativeBudget) * 100 : 0;
    points.push({
      date: day,
      cumulativeBudget,
      cumulativeRevenue,
      roiPercentage,
    });
  }

  return { points, latestRoiPercentage: points[points.length - 1]?.roiPercentage || 0 };
}
