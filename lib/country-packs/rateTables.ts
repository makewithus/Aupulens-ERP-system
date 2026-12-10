/**
 * LOC-02 (§62.5.1, P9): dated rate tables. Rates never live in code: the bundled copies are
 * `packs/<pack>/rates/*.json`, seeded into `country_pack_rates`. Pure (no models), so the
 * existing synchronous GST/HSN/TDS callers can read the bundled tables directly.
 */
import inGstRates from "@/packs/in/rates/gst_rates.json";
import inHsnSac from "@/packs/in/rates/hsn_sac.json";
import inTdsRates from "@/packs/in/rates/tds_rates.json";
import inTcsRates from "@/packs/in/rates/tcs_rates.json";
import inPayrollStatutory from "@/packs/in/rates/payroll_statutory.json";
import { businessDate, isValidDateOnly } from "@/lib/accounting/reportDate";
import { type CountryPackId, CountryPackError } from "./contract";

export interface RateRow<V = Record<string, unknown>> {
  key: string;
  /** First IST calendar day the row applies (YYYY-MM-DD). */
  effectiveFrom: string;
  /** Last IST calendar day the row applies (inclusive); open-ended when absent. */
  effectiveTo?: string | null;
  value: V;
}

export interface RateTableFile {
  packId: CountryPackId;
  table: string;
  version: number;
  rows: RateRow[];
}

const BUILTIN_RATE_TABLES = [inGstRates, inHsnSac, inTdsRates, inTcsRates, inPayrollStatutory] as RateTableFile[];

export function listBuiltInRateTables(): RateTableFile[] {
  return BUILTIN_RATE_TABLES;
}

export function getBuiltInRateTable(packId: CountryPackId, table: string): RateTableFile | undefined {
  return BUILTIN_RATE_TABLES.find((t) => t.packId === packId && t.table === table);
}

/** The IST calendar day a rate is read for: a YYYY-MM-DD string as given, or a Date's IST day. */
export function rateDay(asOf: Date | string = new Date()): string {
  const day = typeof asOf === "string" ? (isValidDateOnly(asOf) ? asOf : null) : businessDate(asOf);
  if (!day) throw new CountryPackError("INVALID_AS_OF", 422, `"${String(asOf)}" is not a valid date (expected YYYY-MM-DD).`);
  return day;
}

/**
 * Rows in force on `asOf`: per key, the row with the latest effectiveFrom on or before the day,
 * unless that row ended before it. Keeps the table's order (GST resolution takes the first match).
 */
export function effectiveRows<T extends RateRow<unknown>>(rows: readonly T[], asOf: Date | string = new Date()): T[] {
  const day = rateDay(asOf);
  const winner = new Map<string, T>();
  for (const row of rows) {
    if (row.effectiveFrom > day) continue;
    const current = winner.get(row.key);
    if (!current || row.effectiveFrom > current.effectiveFrom) winner.set(row.key, row);
  }
  return rows.filter((row) => winner.get(row.key) === row && !(row.effectiveTo && row.effectiveTo < day));
}

/** Bundled rows of a pack's table in force on `asOf` ([] when the pack has no such table). */
export function builtInRates<V = Record<string, unknown>>(
  packId: CountryPackId,
  table: string,
  asOf: Date | string = new Date(),
): RateRow<V>[] {
  return effectiveRows((getBuiltInRateTable(packId, table)?.rows ?? []) as RateRow<V>[], asOf);
}
