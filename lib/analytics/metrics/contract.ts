/**
 * CH-03 (PRD §63.4.2–63.4.3): analytics request and response contract, and the business-calendar
 * buckets. Client-safe. Days are IST business days "YYYY-MM-DD" (lib/accounting/statements/periods.ts).
 */
import { z } from "zod";
import { METRIC_IDS } from "./registry";
import { isDay, priorPeriod, priorYear, splitRange, type DayRange } from "@/lib/accounting/statements/periods";
import type { Grain } from "@/lib/format/date";

export type { Grain };
export const GRAINS = ["day", "week", "month", "quarter", "fy"] as const;
export const COMPARES = ["none", "prev_period", "prev_year"] as const;
export type CompareMode = (typeof COMPARES)[number];
/** §63.5 Performance: points per series; the server raises the grain past it. */
export const MAX_POINTS = 400;
export const MAX_BATCH = 12;
export const MAX_BREAKDOWN_MEMBERS = 8;
export const OTHER_MEMBER = "Other";

const day = z.string().refine(isDay, "must be a date YYYY-MM-DD");
export const seriesQuerySchema = z
  .object({
    metric: z.enum(METRIC_IDS),
    from: day,
    to: day,
    grain: z.enum(GRAINS).default("month"),
    compare: z.enum(COMPARES).default("none"),
  })
  .strict()
  .refine((q) => q.from <= q.to, { message: "from must not be after to", path: ["from"] });
export type SeriesQuery = z.infer<typeof seriesQuerySchema>;
export const batchSchema = z.object({ series: z.array(seriesQuerySchema).min(1).max(MAX_BATCH) }).strict();

const num = z.number().nullable();
export const chartSeriesResponseSchema = z.object({
  metric: z.enum(METRIC_IDS),
  label: z.string(),
  unit: z.enum(["INR", "USD", "count", "qty", "percent", "ratio", "days"]),
  currency: z.enum(["INR", "USD"]).optional(),
  grain: z.enum(GRAINS),
  timeZone: z.string(),
  buckets: z.array(z.object({
    start: z.string(),
    end: z.string(),
    value: num,
    compare: num.optional(),
    compareStart: z.string().optional(),
    compareEnd: z.string().optional(),
    series: z.record(z.string(), num).optional(),
  })),
  total: num,
  stamp: z.object({
    ledgerSeq: z.number(),
    computedAt: z.string(),
    source: z.enum(["ledger_store", "posted_journals"]),
    statementLine: z.array(z.string()).optional(),
    reconciles: z.object({ report: z.string(), line: z.string(), value: z.number(), diff: z.number() }).optional(),
    excluded: z.array(z.object({ reason: z.enum(["unmapped_account", "draft", "future_dated"]), count: z.number(), amount: z.number() })).optional(),
  }),
  state: z.enum(["ok", "empty", "partial"]),
});
export type ChartSeriesResponse = z.infer<typeof chartSeriesResponseSchema>;
export type Bucket = ChartSeriesResponse["buckets"][number];

const addDays = (d: string, n: number) => {
  const [y, m, dd] = d.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, dd + n)).toISOString().slice(0, 10);
};
/** 1 = Monday … 7 = Sunday, for a calendar day (no time zone involved). */
const isoWeekday = (d: string) => ((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;

/** Contiguous buckets covering [from, to] exactly; weeks start Monday, fy is April–March; edges are clipped to the range. */
export function makeBuckets(from: string, to: string, grain: Grain): DayRange[] {
  if (grain === "month" || grain === "quarter") return splitRange(from, to, grain);
  if (grain === "fy") return splitRange(from, to, "year");
  const out: DayRange[] = [];
  let start = from;
  while (start <= to) {
    let end = grain === "day" ? start : addDays(start, 7 - isoWeekday(start));
    if (end > to) end = to;
    out.push({ from: start, to: end });
    start = addDays(end, 1);
  }
  return out;
}

/** The requested grain, raised until the range fits in MAX_POINTS buckets. */
export function fitGrain(from: string, to: string, grain: Grain): Grain {
  let i = GRAINS.indexOf(grain);
  // Day and week counts are known without building the list.
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
  while (i < GRAINS.length - 1 && (GRAINS[i] === "day" ? days : GRAINS[i] === "week" ? Math.ceil(days / 7) + 1 : makeBuckets(from, to, GRAINS[i]).length) > MAX_POINTS) i += 1;
  return GRAINS[i];
}

/** CH-07 (§63.5): the fixed ageing buckets, by days past the due date (IST business days). */
export const AGEING_BUCKETS = [
  { id: "not_due", label: "Not due", min: -Infinity, max: 0 },
  { id: "1_30", label: "1–30", min: 1, max: 30 },
  { id: "31_60", label: "31–60", min: 31, max: 60 },
  { id: "61_90", label: "61–90", min: 61, max: 90 },
  { id: "90_plus", label: "90+", min: 91, max: Infinity },
] as const;
export type AgeingBucketId = (typeof AGEING_BUCKETS)[number]["id"];

export const daysPastDue = (dueDay: string, today: string) => Math.round((Date.parse(today) - Date.parse(dueDay)) / 86_400_000);
export const ageingBucketOf = (dpd: number) => AGEING_BUCKETS.find((b) => dpd <= b.max) ?? AGEING_BUCKETS[4];

/** Due days [from, to] ("" = open end) whose items sit in bucket `id` on `today`; null for an unknown id. */
export function ageingDueWindow(id: string, today: string): { from: string; to: string } | null {
  const b = AGEING_BUCKETS.find((x) => x.id === id);
  if (!b) return null;
  return { from: Number.isFinite(b.max) ? addDays(today, -b.max) : "", to: Number.isFinite(b.min) ? addDays(today, -b.min) : "" };
}

/** The compare bucket aligned with `b`: the same days a year earlier, or the same-length period just before. */
export function compareRange(b: DayRange, mode: CompareMode): DayRange | null {
  if (mode === "none") return null;
  return mode === "prev_year" ? priorYear(b) : priorPeriod(b);
}
