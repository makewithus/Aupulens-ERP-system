/**
 * ACC-12 column periods (PRD §66.5): month, quarter, year (Indian FY, April–March) or total,
 * and the ranges a comparative column reads. Days are IST business days as "YYYY-MM-DD".
 */
export type ColumnMode = "month" | "quarter" | "year" | "total";
export type DayRange = { from: string; to: string };

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const pad = (n: number) => String(n).padStart(2, "0");
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const parse = (day: string) => day.split("-").map(Number) as [number, number, number];
const ymd = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;

export function isDay(value: unknown): value is string {
  if (typeof value !== "string" || !DAY.test(value)) return false;
  const [y, m, d] = parse(value);
  return m >= 1 && m <= 12 && d >= 1 && d <= lastDay(y, m);
}

function addMonths(y: number, m: number, n: number): [number, number] {
  const i = y * 12 + (m - 1) + n;
  return [Math.floor(i / 12), (i % 12) + 1];
}

function addDays(day: string, n: number): string {
  const [y, m, d] = parse(day);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** First day of the Indian fiscal year that contains `day`. */
export function fiscalYearStartDay(day: string): string {
  const [y, m] = parse(day);
  return ymd(m >= 4 ? y : y - 1, 4, 1);
}

/** Split [from, to] into calendar months, quarters (Apr–Jun, Jul–Sep, Oct–Dec, Jan–Mar) or fiscal years, clipped to the range. */
export function splitRange(from: string, to: string, mode: ColumnMode): DayRange[] {
  if (mode === "total") return [{ from, to }];
  const step = mode === "month" ? 1 : mode === "quarter" ? 3 : 12;
  let [y, m] = parse(from);
  if (mode === "quarter") m -= (m - 1) % 3;
  if (mode === "year") [y, m] = m >= 4 ? [y, 4] : [y - 1, 4];
  const out: DayRange[] = [];
  while (ymd(y, m, 1) <= to) {
    const [ey, em] = addMonths(y, m, step - 1);
    const start = ymd(y, m, 1);
    const end = ymd(ey, em, lastDay(ey, em));
    out.push({ from: start < from ? from : start, to: end > to ? to : end });
    [y, m] = addMonths(y, m, step);
  }
  return out;
}

const isMonthStart = (day: string) => day.endsWith("-01");
const isMonthEnd = (day: string) => {
  const [y, m, d] = parse(day);
  return d === lastDay(y, m);
};

/** The same calendar dates a year earlier; a month end stays a month end (29 Feb ↔ 28 Feb). */
export function priorYear(range: DayRange): DayRange {
  const shift = (day: string) => {
    const [y, m, d] = parse(day);
    return ymd(y - 1, m, isMonthEnd(day) ? lastDay(y - 1, m) : Math.min(d, lastDay(y - 1, m)));
  };
  return { from: shift(range.from), to: shift(range.to) };
}

/** The period of the same length just before: whole months shift by their month count, other ranges by their day count. */
export function priorPeriod(range: DayRange): DayRange {
  if (isMonthStart(range.from) && isMonthEnd(range.to)) {
    const [fy, fm] = parse(range.from);
    const [ty, tm] = parse(range.to);
    const months = (ty * 12 + tm) - (fy * 12 + fm) + 1;
    const [sy, sm] = addMonths(fy, fm, -months);
    const [ey, em] = addMonths(ty, tm, -months);
    return { from: ymd(sy, sm, 1), to: ymd(ey, em, lastDay(ey, em)) };
  }
  const days = Math.round((Date.parse(range.to) - Date.parse(range.from)) / 86_400_000) + 1;
  return { from: addDays(range.from, -days), to: addDays(range.to, -days) };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Budget `periodLabel` (lib/accounting/budgetSegments.ts: "Apr 2026", "Q1 (Apr-Jun 2026)", or the FY label) → its days. */
export function budgetLabelRange(label: string, fiscalYear: string): DayRange | null {
  const fyYear = Number(fiscalYear.match(/(\d{4})/)?.[1]);
  if (label === fiscalYear && fyYear) return { from: ymd(fyYear, 4, 1), to: ymd(fyYear + 1, 3, 31) };
  const q = label.match(/^Q[1-4] \(([A-Z][a-z]{2})-([A-Z][a-z]{2}) (\d{4})\)$/);
  if (q) {
    const sm = MONTHS.indexOf(q[1]) + 1;
    const em = MONTHS.indexOf(q[2]) + 1;
    const y = Number(q[3]);
    return sm && em ? { from: ymd(y, sm, 1), to: ymd(y, em, lastDay(y, em)) } : null;
  }
  const mo = label.match(/^([A-Z][a-z]{2}) (\d{4})$/);
  if (mo) {
    const m = MONTHS.indexOf(mo[1]) + 1;
    const y = Number(mo[2]);
    return m ? { from: ymd(y, m, 1), to: ymd(y, m, lastDay(y, m)) } : null;
  }
  return null;
}

export function columnLabel(range: DayRange, mode: ColumnMode): string {
  const [fy, fm] = parse(range.from);
  const [ty, tm] = parse(range.to);
  if (mode === "month" && fy === ty && fm === tm) return `${MONTHS[fm - 1]} ${fy}`;
  if (mode === "year") {
    const start = Number(fiscalYearStartDay(range.from).slice(0, 4));
    return `FY ${start}-${String(start + 1).slice(2)}`;
  }
  if (mode === "quarter") return `${MONTHS[fm - 1]}-${MONTHS[tm - 1]} ${ty}`;
  return `${range.from} to ${range.to}`;
}
