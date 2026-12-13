import { BUSINESS_TIMEZONE, dateInTimeZone } from "@/lib/accounting/reportDate";
import { fiscalYearStartDay } from "@/lib/accounting/statements/periods";

/** One en-IN money format for the statement and account screens (PRD §4.8): ₹ with lakh grouping, negatives in brackets. */
export function money(minor: number | null | undefined): string {
  if (minor === null || minor === undefined) return "";
  const s = (Math.abs(minor) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return minor < 0 ? `(${s})` : s;
}

/** A balance with its side, e.g. "12,500.00 Dr". Debit positive. */
export function drCr(minor: number | null | undefined): string {
  if (!minor) return "0.00";
  return `${money(Math.abs(minor))} ${minor > 0 ? "Dr" : "Cr"}`;
}

export function dayLabel(day: string | null | undefined): string {
  if (!day) return "";
  const [y, m, d] = day.slice(0, 10).split("-");
  return `${d}/${m}/${y}`;
}

export const today = () => dateInTimeZone(new Date(), BUSINESS_TIMEZONE);

export type PeriodPreset = "month" | "quarter" | "fy" | "asof" | "custom";
export const PERIOD_PRESETS: Array<[PeriodPreset, string]> = [
  ["month", "This month"],
  ["quarter", "This quarter"],
  ["fy", "This financial year to date"],
  ["asof", "As of a date"],
  ["custom", "Custom range"],
];

/** COA-07 period control (§67.4). Quarters follow the Indian FY (Apr–Jun, Jul–Sep, Oct–Dec, Jan–Mar). "As of" reads the FY to that day, so its closing is the balance on that day. */
export function presetRange(preset: PeriodPreset, custom: { from: string; to: string }): { from: string; to: string } {
  const t = today();
  const [y, m] = t.split("-").map(Number);
  const pad = (n: number) => String(n).padStart(2, "0");
  if (preset === "month") return { from: `${y}-${pad(m)}-01`, to: t };
  if (preset === "quarter") {
    const qm = m >= 4 ? 4 + 3 * Math.floor((m - 4) / 3) : 1;
    return { from: `${y}-${pad(qm)}-01`, to: t };
  }
  if (preset === "asof") return { from: fiscalYearStartDay(custom.to || t), to: custom.to || t };
  if (preset === "custom") return { from: custom.from || fiscalYearStartDay(t), to: custom.to || t };
  return { from: fiscalYearStartDay(t), to: t };
}

export const selectClass =
  "h-9 rounded-none border border-border bg-background px-2.5 font-sans text-sm text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50";
export const inputClass =
  "h-9 rounded-none border border-border bg-background px-2.5 font-mono text-sm tabular-nums text-foreground placeholder:text-muted-foreground/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50";
export const positiveBadgeClass =
  "rounded-none font-mono text-[11px] border-(--positive)/40 bg-(--positive)/10 text-(--positive)";
export const cardSurfaceClass = "rounded-none border border-border bg-card";
export const alertBannerClass =
  "rounded-none border border-(--negative)/40 bg-(--negative)/10 px-3.5 py-2.5 font-sans text-sm text-(--negative-text)";
export const warningBannerClass =
  "rounded-none border border-(--warning)/40 bg-(--warning)/10 px-3.5 py-2.5 font-sans text-sm text-(--warning)";
export const infoBannerClass =
  "rounded-none border border-border bg-card px-3.5 py-2.5 font-sans text-sm text-muted-foreground";
