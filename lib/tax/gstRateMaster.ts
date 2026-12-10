import { builtInRates } from "@/lib/country-packs/rateTables";

export interface GstRateRule {
  chapter?: string;
  heading?: string;
  subheading?: string;
  tariffItem?: string;
  serviceCode?: string; // SAC
  type: "goods" | "service";
  description: string;
  cgst: number;
  sgst: number;
  igst: number;
  cess: number;
  treatment: "taxable" | "exempt" | "nil" | "non-gst" | "out-of-scope";
  conditions?: string[];
  effectiveFrom: string;
  effectiveTo?: string;
  sourceNotification: string;
  sourceUrl?: string;
  verificationStatus: "VERIFIED" | "CONDITIONAL" | "REVIEW_REQUIRED" | "EXEMPT_OR_NIL";
}

/** Rules in force on `asOf` from the India pack's `gst_rates` table (LOC-02: rates are data, not code). */
export function gstRatesInForce(asOf: Date | string = new Date()): GstRateRule[] {
  return builtInRates<Omit<GstRateRule, "effectiveFrom" | "effectiveTo">>("IN", "gst_rates", asOf).map((row) => ({
    ...row.value,
    effectiveFrom: row.effectiveFrom,
    ...(row.effectiveTo ? { effectiveTo: row.effectiveTo } : {}),
  }));
}

export function resolveGstRate(code: string, type: "goods" | "service", asOf: Date | string = new Date()): GstRateRule[] {
  const normalizedCode = code.trim().replace(/^0+/, ''); // In rate rules we might match chapter/heading without leading zero or keep it. Actually let's keep exact string but match prefixes.
  
  // Clean code for matching: for HSN, first 2 are chapter, first 4 are heading, first 6 are subheading.
  const chapter = code.substring(0, 2);
  const heading = code.substring(0, 4);
  const subheading = code.substring(0, 6);
  
  // For services, SAC starts with 99
  const isService = type === "service" || code.startsWith("99");

  const matches = gstRatesInForce(asOf).filter(rule => {
    if (rule.type !== type && !(isService && rule.type === "service")) return false;
    
    if (rule.type === "service") {
      if (rule.serviceCode && code.startsWith(rule.serviceCode)) return true;
      return false;
    } else {
      if (rule.tariffItem) return code.startsWith(rule.tariffItem);
      if (rule.subheading) return code.startsWith(rule.subheading);
      if (rule.heading) return code.startsWith(rule.heading);
      if (rule.chapter) return code.startsWith(rule.chapter);
      return false;
    }
  });

  return matches;
}
