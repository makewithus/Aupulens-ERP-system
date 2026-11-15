/**
 * Calendar-based range and timeframe helpers shared by TradingLineChart and DailyBrickBarChart (Phase 3, A-06).
 * Points carry date-only values ("YYYY-MM-DD", "YYYY-MM", "Jan 2026"); they are handled as calendar dates in UTC,
 * so a day never moves with the viewer's or the server's timezone. Business-day bucketing on the server (A-07) is separate.
 */

const DAY_MS = 86_400_000;

export type Timeframe = "D" | "W" | "M" | "Q" | "Y";
export const TIMEFRAMES: Timeframe[] = ["D", "W", "M", "Q", "Y"];

/** Calendar date of a point as UTC midnight ms, or null when it isn't a date. */
export function pointDateMs(date: unknown): number | null {
  if (date instanceof Date) return isNaN(date.getTime()) ? null : Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const s = String(date ?? "").trim();
  const iso = /^(\d{4})-(\d{2})(?:-(\d{2}))?/.exec(s);
  if (iso) return Date.UTC(Number(iso[1]), Number(iso[2]) - 1, iso[3] ? Number(iso[3]) : 1);
  // Month labels such as "Jan 2026" (no day): first of that month.
  const my = /^([A-Za-z]{3})[a-z]*\s+(\d{4})$/.exec(s);
  if (my) {
    const m = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(my[1].toLowerCase());
    return m < 0 ? null : Date.UTC(Number(my[2]), m, 1);
  }
  return null;
}

/** Calendar days from the first to the last point, inclusive; null when any date can't be read (e.g. "Jan" without a year). */
export function historySpanDays(points: { date?: unknown }[]): number | null {
  if (points.length === 0) return 0;
  const first = pointDateMs(points[0].date);
  const last = pointDateMs(points[points.length - 1].date);
  if (first === null || last === null) return null;
  return Math.round((last - first) / DAY_MS) + 1;
}

/**
 * Start index of the last `days` calendar days, counted back from the last point (points sorted by date).
 * Falls back to the last `days` points when dates can't be read, which was the old behaviour.
 */
export function presetStartIndex(points: { date?: unknown }[], days: number): number {
  const n = points.length;
  const last = n > 0 ? pointDateMs(points[n - 1].date) : null;
  if (last === null) return Math.max(0, n - days);
  const from = last - (days - 1) * DAY_MS;
  for (let i = 0; i < n; i++) {
    const t = pointDateMs(points[i].date);
    if (t === null) return Math.max(0, n - days);
    if (t >= from) return i;
  }
  return n - 1;
}

/** A preset is offered only when the data reaches back at least that far; "ALL" (or unreadable dates) is always offered. */
export function presetAvailable(days: number, label: string, spanDays: number | null): boolean {
  return label === "ALL" || spanDays === null || days <= spanDays;
}

function bucketStart(t: number, tf: Timeframe): number {
  const d = new Date(t);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  switch (tf) {
    case "W": return t - ((d.getUTCDay() + 6) % 7) * DAY_MS; // Monday
    case "M": return Date.UTC(y, m, 1);
    case "Q": return Date.UTC(y, m - (m % 3), 1);
    case "Y": return Date.UTC(y, 0, 1);
    default: return t;
  }
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function bucketLabel(t: number, tf: Timeframe): string {
  const d = new Date(t);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  switch (tf) {
    case "W": return `Wk ${d.getUTCDate()} ${MONTHS[m]} ${y}`;
    case "M": return `${MONTHS[m]} ${y}`;
    case "Q": return `Q${Math.floor(m / 3) + 1} ${y}`;
    case "Y": return String(y);
    default: return `${d.getUTCDate()} ${MONTHS[m]} ${y}`;
  }
}

/**
 * Sums a FLOW series (amount per period: revenue, orders, inflow) into week/month/quarter/year buckets.
 * Never use it for balances or cumulative series: summing balances is meaningless. Only periods that have points
 * appear (no invented zero periods). Returns null when a date can't be read (caller keeps the original points).
 * "D" groups by calendar day, so several records on one day become one daily total.
 */
export type BucketPoint = { date: string; value: number; label: string; points: number };
export function bucketFlowSeries(points: { date?: unknown; value: number }[], tf: Timeframe): BucketPoint[] | null {
  const buckets = new Map<number, BucketPoint>();
  for (const p of points) {
    const t = pointDateMs(p.date);
    if (t === null) return null;
    const start = bucketStart(t, tf);
    const b = buckets.get(start) ?? { date: new Date(start).toISOString().slice(0, 10), value: 0, label: bucketLabel(start, tf), points: 0 };
    b.value += Number(p.value) || 0;
    b.points += 1;
    buckets.set(start, b);
  }
  return [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b);
}

/**
 * Time-proportional x positions (Batch 3.2): each point's place (0..1) between the first and last date, so a missing
 * day or month leaves a visible gap. Null when there are fewer than two points, a date can't be read, the dates aren't
 * ascending or all share one date: callers then keep the old even spacing.
 */
export function timeFractions(points: { date?: unknown }[]): number[] | null {
  const n = points.length;
  if (n < 2) return null;
  const ts: number[] = [];
  for (const p of points) {
    const t = pointDateMs(p.date);
    if (t === null || (ts.length > 0 && t < ts[ts.length - 1])) return null;
    ts.push(t);
  }
  const span = ts[n - 1] - ts[0];
  return span > 0 ? ts.map((t) => (t - ts[0]) / span) : null;
}

/**
 * Bar slots on a time scale: each bar's slot counted in the smallest gap between neighbours (a day for daily data,
 * about a month for monthly data) and the number of slots the axis needs. Even slots (0..n-1) when dates can't be used.
 */
export function timeSlots(points: { date?: unknown }[]): { slot: number[]; slots: number } {
  const even = { slot: points.map((_, i) => i), slots: Math.max(1, points.length) };
  const f = timeFractions(points);
  if (!f) return even;
  let minGap = Infinity;
  for (let i = 1; i < f.length; i++) minGap = Math.min(minGap, f[i] - f[i - 1]);
  if (!(minGap > 0)) return even;
  const slot = f.map((x) => x / minGap);
  return { slot, slots: slot[slot.length - 1] + 1 };
}

/** Index of the position nearest to `target` (positions ascending). */
export function nearestIndex(positions: number[], target: number): number {
  let best = 0;
  for (let i = 1; i < positions.length; i++) {
    if (Math.abs(positions[i] - target) < Math.abs(positions[best] - target)) best = i;
  }
  return best;
}

/**
 * X-axis label for a point. Ranges over ~4 months show months ("Nov"), shorter ones days ("15 Nov"); the year is added
 * whenever the visible range crosses a calendar year ("Nov 2025", "Jan 2026"). Unreadable dates keep their own label.
 */
export function axisLabel(date: unknown, firstDate: unknown, lastDate: unknown, fallback: string): string {
  const t = pointDateMs(date);
  const a = pointDateMs(firstDate);
  const b = pointDateMs(lastDate);
  if (t === null || a === null || b === null) return fallback;
  const d = new Date(t);
  const multiYear = new Date(a).getUTCFullYear() !== new Date(b).getUTCFullYear();
  const mon = MONTHS[d.getUTCMonth()];
  const year = multiYear ? ` ${d.getUTCFullYear()}` : "";
  return (b - a) / DAY_MS > 120 ? `${mon}${year}` : `${d.getUTCDate()} ${mon}${year}`;
}
