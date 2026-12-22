import type { IAsset } from "@/models/finance/Asset";

/**
 * Straight-line monthly depreciation — extracted from
 * app/api/finance/assets/compute/route.ts's inline calculation (docs/ai/BRIEF-03-BATCH-B.md
 * B.3: "wraps the existing compute endpoint's logic — wrap, don't reimplement"). That route now
 * calls this function too, so both paths are guaranteed to agree — this is a pure refactor, the
 * route's own behaviour/response is unchanged (same input, same output).
 */
export function computeMonthlyDepreciation(
  asset: Pick<IAsset, "originalValue" | "salvageValue" | "durationYears"> & { method?: IAsset["method"] },
  priorAccumulated = 0,
): number {
  const original = Number(asset.originalValue) || 0;
  const salvage = Number(asset.salvageValue) || 0;
  const years = Number(asset.durationYears) || 0;
  if (years <= 0 || original <= salvage) return 0;

  const remaining = Math.max(0, original - salvage - Math.max(0, priorAccumulated));
  if (remaining <= 0) return 0;

  if (asset.method === "degressive") {
    // Double-declining WDV rate on written-down value, capped so book value never falls below salvage.
    const bookValue = Math.max(0, original - Math.max(0, priorAccumulated));
    const annualRate = Math.min(1, 2 / years);
    const monthly = (bookValue * annualRate) / 12;
    return Number(Math.min(remaining, monthly).toFixed(2));
  }

  const annualDepreciation = (original - salvage) / years;
  return Number(Math.min(remaining, annualDepreciation / 12).toFixed(2));
}
