import { BUSINESS_TIMEZONE, dateInTimeZone } from "@/lib/accounting/reportDate";

/**
 * PRD §70 DAA-02: Deterministic date & period resolver relative to `now` in IST (`Asia/Kolkata`).
 * Never uses LLM intuition for calendar dates or FY bounds (April–March India FY).
 */

export interface ResolvedDate {
  ok: true;
  isoDate: string;
  date: Date;
  period?: { from: string; to: string; label: string };
}

export interface DateResolutionError {
  ok: false;
  errorCode: "INVALID_DATE";
  errorDetail: string;
}

const MONTHS: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

const WEEKDAYS: Record<string, number> = {
  sunday: 0, sun: 0,
  monday: 1, mon: 1,
  tuesday: 2, tue: 2, tues: 2,
  wednesday: 3, wed: 3,
  thursday: 4, thu: 4, thur: 4, thurs: 4,
  friday: 5, fri: 5,
  saturday: 6, sat: 6,
};

function makeUtcDate(year: number, month: number, day: number): Date | null {
  if (year < 1900 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return d;
}

function isoOf(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function monthRange(year: number, month: number): { from: string; to: string; label: string } {
  const fromDate = makeUtcDate(year, month, 1)!;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const toDate = makeUtcDate(year, month, lastDay)!;
  return {
    from: isoOf(fromDate),
    to: isoOf(toDate),
    label: `${year}-${String(month).padStart(2, "0")}`,
  };
}

export function resolveDate(input: string | Date | null | undefined, now: Date = new Date()): ResolvedDate | DateResolutionError {
  if (input instanceof Date) {
    if (Number.isNaN(input.getTime())) {
      return { ok: false, errorCode: "INVALID_DATE", errorDetail: "Invalid Date object." };
    }
    const iso = dateInTimeZone(input, BUSINESS_TIMEZONE);
    const [y, m, d] = iso.split("-").map(Number);
    return { ok: true, isoDate: iso, date: makeUtcDate(y, m, d)! };
  }

  const raw = typeof input === "string" ? input.trim() : "";
  const refIso = dateInTimeZone(now, BUSINESS_TIMEZONE);
  const [refYear, refMonth, refDay] = refIso.split("-").map(Number);
  const refUtc = makeUtcDate(refYear, refMonth, refDay)!;

  if (!raw || /^today$/i.test(raw)) {
    return { ok: true, isoDate: refIso, date: refUtc };
  }

  const lower = raw.toLowerCase();
  if (lower === "yesterday") {
    const d = new Date(refUtc.getTime() - 86_400_000);
    return { ok: true, isoDate: isoOf(d), date: d };
  }
  if (lower === "tomorrow") {
    const d = new Date(refUtc.getTime() + 86_400_000);
    return { ok: true, isoDate: isoOf(d), date: d };
  }
  if (lower === "this month") {
    const p = monthRange(refYear, refMonth);
    return { ok: true, isoDate: p.to, date: refUtc, period: p };
  }
  if (lower === "last month" || lower === "previous month") {
    const m = refMonth === 1 ? 12 : refMonth - 1;
    const y = refMonth === 1 ? refYear - 1 : refYear;
    const p = monthRange(y, m);
    const [py, pm, pd] = p.to.split("-").map(Number);
    return { ok: true, isoDate: p.to, date: makeUtcDate(py, pm, pd)!, period: p };
  }
  if (lower === "next month") {
    const m = refMonth === 12 ? 1 : refMonth + 1;
    const y = refMonth === 12 ? refYear + 1 : refYear;
    const p = monthRange(y, m);
    const [py, pm, pd] = p.from.split("-").map(Number);
    return { ok: true, isoDate: p.from, date: makeUtcDate(py, pm, pd)!, period: p };
  }

  // Last <weekday>
  const lastWd = lower.match(/^last\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)$/);
  if (lastWd) {
    const targetDay = WEEKDAYS[lastWd[1]];
    const currentDay = refUtc.getUTCDay();
    const diff = ((currentDay - targetDay + 7) % 7) || 7;
    const d = new Date(refUtc.getTime() - diff * 86_400_000);
    return { ok: true, isoDate: isoOf(d), date: d };
  }

  // FY26 or FY 2025-26 or Q1..Q4 FY26
  const qFy = lower.match(/^(q([1-4])\s+)?fy\s*(\d{2}|\d{4})(?:\s*[-/]\s*(\d{2}))?$/);
  if (qFy) {
    const q = qFy[2] ? Number(qFy[2]) : null;
    const yrToken = Number(qFy[3]);
    // India convention: FY26 means FY 2025-26 (ending March 2026); FY2025-26 means start 2025.
    const startYear = qFy[4]
      ? (yrToken < 100 ? 2000 + yrToken : yrToken)
      : yrToken < 100
        ? 2000 + yrToken - 1
        : yrToken - 1;
    if (q) {
      const startMonth = [4, 7, 10, 1][q - 1];
      const endMonth = [6, 9, 12, 3][q - 1];
      const y1 = q <= 3 ? startYear : startYear + 1;
      const fromD = monthRange(y1, startMonth).from;
      const toD = monthRange(y1, endMonth).to;
      const [ty, tm, td] = toD.split("-").map(Number);
      return { ok: true, isoDate: toD, date: makeUtcDate(ty, tm, td)!, period: { from: fromD, to: toD, label: `Q${q} FY${String(startYear + 1).slice(-2)}` } };
    }
    const fromD = `${startYear}-04-01`;
    const toD = `${startYear + 1}-03-31`;
    return { ok: true, isoDate: toD, date: makeUtcDate(startYear + 1, 3, 31)!, period: { from: fromD, to: toD, label: `FY${startYear}-${String(startYear + 1).slice(-2)}` } };
  }

  // Strict ISO YYYY-MM-DD
  const isoMatch = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (isoMatch) {
    const d = makeUtcDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
    if (!d) return { ok: false, errorCode: "INVALID_DATE", errorDetail: `Invalid date "${raw}".` };
    return { ok: true, isoDate: isoOf(d), date: d };
  }

  // Indian DD/MM/YYYY or DD-MM-YYYY
  const dmyMatch = raw.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dmyMatch) {
    const d = makeUtcDate(Number(dmyMatch[3]), Number(dmyMatch[2]), Number(dmyMatch[1]));
    if (!d) return { ok: false, errorCode: "INVALID_DATE", errorDetail: `Invalid DD/MM/YYYY date "${raw}".` };
    return { ok: true, isoDate: isoOf(d), date: d };
  }

  // "15 Dec" or "15 Dec 2026"
  const textMatch = lower.match(/^(\d{1,2})\s+([a-z]+)(?:\s+(\d{4}))?$/);
  if (textMatch && MONTHS[textMatch[2]]) {
    const day = Number(textMatch[1]);
    const month = MONTHS[textMatch[2]];
    const year = textMatch[3] ? Number(textMatch[3]) : refYear;
    const d = makeUtcDate(year, month, day);
    if (!d) return { ok: false, errorCode: "INVALID_DATE", errorDetail: `Invalid calendar date "${raw}".` };
    return { ok: true, isoDate: isoOf(d), date: d };
  }

  // Month name alone ("October", "Oct 2026")
  const monthOnly = lower.match(/^([a-z]+)(?:\s+(\d{4}))?$/);
  if (monthOnly && MONTHS[monthOnly[1]]) {
    const month = MONTHS[monthOnly[1]];
    const year = monthOnly[2] ? Number(monthOnly[2]) : refYear;
    const p = monthRange(year, month);
    const [ty, tm, td] = p.to.split("-").map(Number);
    return { ok: true, isoDate: p.to, date: makeUtcDate(ty, tm, td)!, period: p };
  }

  return { ok: false, errorCode: "INVALID_DATE", errorDetail: `Could not resolve date from "${raw}".` };
}

