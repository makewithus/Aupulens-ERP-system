function validTimeZone(requestedTimeZone: string | undefined) {
  const timeZone = requestedTimeZone || "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(0);
    return timeZone;
  } catch {
    return "UTC";
  }
}

/** The company's calendar day. Stored values stay UTC; this applies only when reading or displaying them. */
export const BUSINESS_TIMEZONE = "Asia/Kolkata";

type DateInput = Date | string | number | null | undefined;
const toDate = (value: DateInput) => {
  if (value === null || value === undefined || value === "") return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

export function isValidDateOnly(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function dateInTimeZone(date: Date, requestedTimeZone: string) {
  const timeZone = validTimeZone(requestedTimeZone);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function getZonedParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    hour: Number(values.hour),
    minute: Number(values.minute),
    second: Number(values.second),
  };
}

function zonedMidnightToUtc(year: number, month: number, day: number, requestedTimeZone: string) {
  const timeZone = validTimeZone(requestedTimeZone);
  const targetAsUtc = Date.UTC(year, month - 1, day);
  let guess = targetAsUtc;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const local = getZonedParts(new Date(guess), timeZone);
    const representedAsUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second);
    const delta = targetAsUtc - representedAsUtc;
    guess += delta;
    if (delta === 0) break;
  }
  return new Date(guess);
}

/** Returns the last instant of the calendar date encoded in `date` at UTC. */
export function toDateEndInTimeZone(date: Date, timeZone: string) {
  const nextDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1));
  const startOfNextDay = zonedMidnightToUtc(
    nextDay.getUTCFullYear(),
    nextDay.getUTCMonth() + 1,
    nextDay.getUTCDate(),
    timeZone,
  );
  return new Date(startOfNextDay.getTime() - 1);
}

/** YYYY-MM-DD of a stored date in the business timezone; null when there is no valid date. */
export function businessDate(value: DateInput) {
  const date = toDate(value);
  return date ? dateInTimeZone(date, BUSINESS_TIMEZONE) : null;
}

/** "22 Oct 2026" on any server timezone. */
export function formatBusinessDate(value: DateInput) {
  const date = toDate(value);
  return date ? date.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: BUSINESS_TIMEZONE }) : "—";
}

/** For values where the time of day matters: "22 Oct 2026, 2:05 pm IST". */
export function businessTimestamp(value: DateInput) {
  const date = toDate(value);
  return date ? `${date.toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: BUSINESS_TIMEZONE })} IST` : "—";
}

const businessDay = (value: string) => (isValidDateOnly(value) ? value : businessDate(value));

/** Year and month (1-12) of the business month `monthsBack` months before the current one (negative = ahead). */
function businessYearMonth(monthsBack: number, now: Date) {
  const [year, month] = dateInTimeZone(now, BUSINESS_TIMEZONE).split("-").map(Number);
  const d = new Date(Date.UTC(year, month - 1 - monthsBack, 1));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
}

/** "YYYY-MM" of the business month `monthsBack` months before the current one (A-07). */
export function businessMonthKey(monthsBack = 0, now: Date = new Date()) {
  const { year, month } = businessYearMonth(monthsBack, now);
  return `${year}-${String(month).padStart(2, "0")}`;
}

/** 00:00 IST on the 1st of the business month `monthsBack` months before the current one, as a UTC instant (A-07). */
export function businessMonthStart(monthsBack = 0, now: Date = new Date()) {
  const { year, month } = businessYearMonth(monthsBack, now);
  return zonedMidnightToUtc(year, month, 1, BUSINESS_TIMEZONE);
}

/**
 * The last calendar day of that business month as a date-only value (UTC midnight). Pass it as `endDate` with
 * `endDateTimeZone: BUSINESS_TIMEZONE`, which ends the range at 23:59:59.999 IST on that day.
 */
export function businessMonthEndDay(monthsBack = 0, now: Date = new Date()) {
  const { year, month } = businessYearMonth(monthsBack, now);
  return new Date(Date.UTC(year, month, 0));
}

/** 00:00 IST `daysBack` business days before today, as a UTC instant (A-07). */
export function businessDayStart(daysBack = 0, now: Date = new Date()) {
  const [year, month, day] = dateInTimeZone(now, BUSINESS_TIMEZONE).split("-").map(Number);
  const d = new Date(Date.UTC(year, month - 1, day - daysBack));
  return zonedMidnightToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), BUSINESS_TIMEZONE);
}

/**
 * Filter for whole business days, both ends inclusive: 00:00:00.000 IST on `from` to 23:59:59.999 IST on `to`. Takes
 * YYYY-MM-DD (or anything Date can read); a value with no valid date leaves that end open.
 */
export function businessDayRange(from: string, to: string): Record<string, Date> | undefined {
  const range: Record<string, Date> = {};
  const fromDay = from ? businessDay(from) : null;
  const toDay = to ? businessDay(to) : null;
  if (fromDay) {
    const [year, month, day] = fromDay.split("-").map(Number);
    range.$gte = zonedMidnightToUtc(year, month, day, BUSINESS_TIMEZONE);
  }
  if (toDay) range.$lte = toDateEndInTimeZone(new Date(`${toDay}T00:00:00.000Z`), BUSINESS_TIMEZONE);
  return Object.keys(range).length ? range : undefined;
}
