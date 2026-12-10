// Resident withholding defaults. Rates are data (LOC-02): packs/in/rates/{tds,tcs}_rates.json,
// effective 1 April 2026 (Income-tax Act 2025 as amended by Finance Act 2026, ss. 393–394).
// Thresholds, PAN, certificates and special/non-resident rates require taxpayer-specific review.
// Legacy references are search aids, not current return-filing section codes.
import { builtInRates } from "@/lib/country-packs/rateTables";

type WithholdingRow = { description: string; legacy: string | null; rate: number; sectionCode: string };

const presets = (table: "tds_rates" | "tcs_rates") =>
  builtInRates<WithholdingRow>("IN", table).map(({ value: { description, legacy, rate, sectionCode } }) => ({
    label: legacy ? `${description} (${rate}%; legacy ${legacy})` : `${description} (${rate}%)`,
    rate,
    sectionCode,
  }));

export const TDS_RATES = presets("tds_rates");
export const TCS_RATES = presets("tcs_rates");
