/**
 * CH-04 (PRD §63.5): the one money format for charts. Client-safe (no imports).
 * INR full: "12,34,567.00". INR axis: below 1 lakh "45,000", then "15 L", "1.25 Cr", "120 Cr".
 * USD (US pack): full "$1,234,567.00", axis "$1.5M". Negatives take a leading minus, never brackets.
 * No currency symbol on INR: the axis title or column header names the unit.
 */
export type MoneyCurrency = "INR" | "USD";
export type MoneyStyle = "full" | "axis";

/** Shown for a value that cannot be computed (a ratio over zero, no data). */
export const NO_VALUE = "--";

const trim = (n: number) => String(Number(n.toFixed(2)));

export function formatMoney(
  value: number | null | undefined,
  opts: { currency?: MoneyCurrency; style?: MoneyStyle } = {},
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return NO_VALUE;
  const { currency = "INR", style = "full" } = opts;
  if (currency === "USD") {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      ...(style === "axis" ? { notation: "compact", maximumFractionDigits: 1 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
    }).format(value);
  }
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  if (style === "full") return sign + abs.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (abs < 1e5) return sign + Math.round(abs).toLocaleString("en-IN");
  if (abs < 1e7) return `${sign}${trim(abs / 1e5)} L`;
  return `${sign}${trim(abs / 1e7)} Cr`;
}

/** A chart value in its metric unit (registry `unit`). */
export function formatMetricValue(
  value: number | null | undefined,
  unit: string,
  style: MoneyStyle = "full",
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return NO_VALUE;
  if (unit === "INR" || unit === "USD") return formatMoney(value, { currency: unit, style });
  if (unit === "percent") return `${value.toFixed(1)}%`;
  if (unit === "ratio") return `${value.toFixed(2)}x`;
  if (unit === "days") return `${Math.round(value).toLocaleString("en-IN")} d`;
  return style === "axis" ? formatMoney(value, { style: "axis" }) : value.toLocaleString("en-IN", { maximumFractionDigits: 2 });
}

/**
 * Percentage change for a KPI badge (§63.5 Comparison): null when the prior value is 0 or missing,
 * or when the signs differ, so the badge is hidden instead of showing "+0.0%".
 */
export function percentChange(current: number | null | undefined, prior: number | null | undefined): number | null {
  if (current === null || current === undefined || prior === null || prior === undefined) return null;
  if (prior === 0 || (current !== 0 && Math.sign(current) !== Math.sign(prior))) return null;
  return ((current - prior) / Math.abs(prior)) * 100;
}
