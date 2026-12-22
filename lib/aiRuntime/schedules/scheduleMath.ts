import type { AiScheduleFrequency } from "@/models/ai/AiSchedule";
import type { IAiSchedulePeriod } from "@/models/ai/AiSchedule";
import type { IAsset } from "@/models/finance/Asset";
import { computeMonthlyDepreciation } from "@/lib/accounting/depreciation";
import { AI_SCHEDULE_FREQUENCY, AI_SCHEDULE_PERIOD_STATUS } from "@/models/ai/AiSchedule";

/**
 * Pure schedule arithmetic (docs/ai/BRIEF-03-BATCH-B.md B.1) — no DB, no model calls, fully
 * unit-testable. Two invariants this module exists to guarantee:
 *   1. sum(periods[].amount) === totalAmount, exactly, to the smallest currency unit — the
 *      rounding remainder goes to the FINAL period, never spread.
 *   2. Part-period arithmetic is explicit day-count proration on actual month lengths, not a
 *      naive equal split.
 */

const MONTHS_PER_BUCKET: Record<AiScheduleFrequency, number> = {
  [AI_SCHEDULE_FREQUENCY.MONTHLY]: 1,
  [AI_SCHEDULE_FREQUENCY.QUARTERLY]: 3,
  [AI_SCHEDULE_FREQUENCY.ANNUAL]: 12,
};

/** The last day of the calendar bucket (month/quarter/year) containing `date`, aligned to real
 *  calendar boundaries (e.g. monthly buckets are calendar months, not "this day-of-month to the
 *  same day next month") — this is what makes a 12-month policy starting on the 17th produce a
 *  genuinely partial first bucket (17th–end of that month), not an artificially-shifted one. */
function calendarBucketEnd(date: Date, monthsPerBucket: number): Date {
  const bucketIndex = Math.floor(date.getUTCMonth() / monthsPerBucket);
  const bucketEndMonthExclusive = (bucketIndex + 1) * monthsPerBucket;
  const boundary = new Date(Date.UTC(date.getUTCFullYear(), bucketEndMonthExclusive, 1));
  return new Date(boundary.getTime() - 24 * 60 * 60 * 1000);
}

function nextDay(date: Date): Date {
  return new Date(date.getTime() + 24 * 60 * 60 * 1000);
}

function daysBetweenInclusive(a: Date, b: Date): number {
  const msPerDay = 24 * 60 * 60 * 1000;
  return Math.round((b.getTime() - a.getTime()) / msPerDay) + 1;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function periodKeyFor(bucketStart: Date, frequency: AiScheduleFrequency): string {
  const year = bucketStart.getUTCFullYear();
  const month = bucketStart.getUTCMonth(); // 0-11
  if (frequency === AI_SCHEDULE_FREQUENCY.ANNUAL) return `${year}`;
  if (frequency === AI_SCHEDULE_FREQUENCY.QUARTERLY) return `${year}-Q${Math.floor(month / 3) + 1}`;
  return `${year}-${String(month + 1).padStart(2, "0")}`;
}

export interface BuildPeriodsResult {
  periods: IAiSchedulePeriod[];
  totalAmount: number;
}

/**
 * Builds the period breakdown for [startDate, endDate] at the given frequency, day-count
 * proportioned against `totalAmount`. Buckets are chunked forward from `startDate` in
 * `frequency`-month increments (not necessarily calendar-aligned) — a 12-month/quarterly
 * schedule always produces exactly 4 buckets regardless of starting month.
 */
export function buildPeriods(
  startDate: Date,
  endDate: Date,
  frequency: AiScheduleFrequency,
  totalAmount: number,
): IAiSchedulePeriod[] {
  const totalDays = daysBetweenInclusive(startDate, endDate);
  const dailyRate = totalAmount / totalDays;
  const monthsPerBucket = MONTHS_PER_BUCKET[frequency];

  const buckets: { start: Date; end: Date }[] = [];
  let cursor = new Date(startDate);
  while (cursor.getTime() <= endDate.getTime()) {
    const bucketStart = new Date(cursor);
    const calendarEnd = calendarBucketEnd(cursor, monthsPerBucket);
    const bucketEnd = calendarEnd.getTime() > endDate.getTime() ? new Date(endDate) : calendarEnd;
    buckets.push({ start: bucketStart, end: bucketEnd });
    cursor = nextDay(bucketEnd);
  }

  const periods: IAiSchedulePeriod[] = buckets.map((b) => {
    const daysInBucket = daysBetweenInclusive(b.start, b.end);
    return {
      periodKey: periodKeyFor(b.start, frequency),
      dueDate: b.end,
      amount: round2(dailyRate * daysInBucket),
      status: AI_SCHEDULE_PERIOD_STATUS.PENDING,
    };
  });

  // Invariant 1: the rounding remainder goes to the FINAL period, never spread.
  const sumExceptLast = periods.slice(0, -1).reduce((s, p) => s + p.amount, 0);
  if (periods.length > 0) {
    periods[periods.length - 1].amount = round2(totalAmount - sumExceptLast);
  }

  return periods;
}

/** Sums to the smallest currency unit — used by both the builder and tests/callers asserting
 *  invariant 1 holds. */
export function sumPeriodAmounts(periods: IAiSchedulePeriod[]): number {
  return round2(periods.reduce((s, p) => s + p.amount, 0));
}

/**
 * Depreciation periods from `startDate`. Unlike `buildPeriods`, the amount is rate-driven: each month asks
 * `computeMonthlyDepreciation` with what is accumulated by then, so straight line stays flat and WDV falls month by
 * month. The first period is pro-rated by days; WDV ends with the asset's useful life, its final period taking what is
 * left. The amounts always sum to cost less salvage less `priorAccumulated`.
 */
export function buildDepreciationPeriods(
  asset: Pick<IAsset, "purchaseDate" | "originalValue" | "salvageValue" | "durationYears" | "method">,
  priorAccumulated = 0,
  startDate: Date = asset.purchaseDate,
): IAiSchedulePeriod[] {
  const totalDepreciable = round2(asset.originalValue - (asset.salvageValue || 0) - priorAccumulated);
  if (totalDepreciable <= 0 || computeMonthlyDepreciation(asset, priorAccumulated) <= 0) return [];
  const lifeEnd = new Date(asset.purchaseDate);
  lifeEnd.setUTCMonth(lifeEnd.getUTCMonth() + Math.round(asset.durationYears * 12));
  lifeEnd.setUTCDate(lifeEnd.getUTCDate() - 1);
  const periods: IAiSchedulePeriod[] = [];
  let remaining = totalDepreciable;
  let cursor = new Date(startDate);

  while (remaining > 0.005) {
    const monthEnd = calendarBucketEnd(cursor, 1);
    const daysInMonth = daysBetweenInclusive(new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth(), 1)), monthEnd);
    const daysActive = daysBetweenInclusive(cursor, monthEnd);
    const monthlyRate = computeMonthlyDepreciation(asset, round2(priorAccumulated + totalDepreciable - remaining));
    const rawAmount = periods.length === 0 ? monthlyRate * (daysActive / daysInMonth) : monthlyRate;
    const lastWdvPeriod = asset.method === "degressive" && monthEnd.getTime() >= lifeEnd.getTime();
    const amount = lastWdvPeriod || rawAmount < 0.005 ? remaining : round2(Math.min(rawAmount, remaining));
    periods.push({
      periodKey: periodKeyFor(cursor, AI_SCHEDULE_FREQUENCY.MONTHLY),
      dueDate: monthEnd,
      amount,
      status: AI_SCHEDULE_PERIOD_STATUS.PENDING,
    });
    remaining = round2(remaining - amount);
    cursor = nextDay(monthEnd);
  }

  const sumExceptLast = periods.slice(0, -1).reduce((s, p) => s + p.amount, 0);
  if (periods.length > 0) {
    periods[periods.length - 1].amount = round2(totalDepreciable - sumExceptLast);
  }

  return periods;
}
