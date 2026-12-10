/**
 * CH-04 (PRD §63.5): chart date labels for business days ("YYYY-MM-DD" in the entity's time zone,
 * IST for India). Client-safe. "4 Dec", "Dec 2026", "Q3 FY27", "FY 2026-27"; never en-US.
 */
export type Grain = "day" | "week" | "month" | "quarter" | "fy";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const parts = (day: string) => day.slice(0, 10).split("-").map(Number) as [number, number, number];

/** Indian fiscal year start year (April–March) of a business day. */
export const fyStartYear = (day: string) => {
  const [y, m] = parts(day);
  return m >= 4 ? y : y - 1;
};

export function formatBucketLabel(start: string, grain: Grain): string {
  const [y, m, d] = parts(start);
  if (grain === "day" || grain === "week") return `${d} ${MONTHS[m - 1]}`;
  if (grain === "month") return `${MONTHS[m - 1]} ${y}`;
  const fy = fyStartYear(start);
  if (grain === "quarter") return `Q${Math.floor(((m + 8) % 12) / 3) + 1} FY${String(fy + 1).slice(2)}`;
  return `FY ${fy}-${String(fy + 1).slice(2)}`;
}

/** Full bucket dates for tooltips: "4 Dec 2026" or "1 Nov 2026 – 30 Nov 2026". */
export function formatBucketRange(start: string, end: string): string {
  const one = (day: string) => {
    const [y, m, d] = parts(day);
    return `${d} ${MONTHS[m - 1]} ${y}`;
  };
  return start === end ? one(start) : `${one(start)} – ${one(end)}`;
}
