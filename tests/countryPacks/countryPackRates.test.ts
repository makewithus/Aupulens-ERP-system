/** LOC-02: effective-dated rate tables (pure; no DB). */
import { describe, expect, it } from "vitest";
import { builtInRates, effectiveRows, listBuiltInRateTables, rateDay } from "@/lib/country-packs/rateTables";
import { resolveGstRate } from "@/lib/tax/gstRateMaster";
import { getBuiltInPack } from "@/lib/country-packs";

const row = (key: string, effectiveFrom: string, rate: number, effectiveTo?: string) => ({ key, effectiveFrom, effectiveTo, value: { rate } });

describe("effectiveRows", () => {
  const rows = [row("a", "2017-07-01", 12), row("b", "2017-07-01", 5, "2025-09-21"), row("a", "2025-09-22", 5), row("c", "2027-01-01", 18)];

  it("picks the latest row on or before the day, keeps table order, drops ended and future rows", () => {
    expect(effectiveRows(rows, "2025-09-21").map((r) => [r.key, r.value.rate])).toEqual([["a", 12], ["b", 5]]);
    expect(effectiveRows(rows, "2025-09-22").map((r) => [r.key, r.value.rate])).toEqual([["a", 5]]);
    expect(effectiveRows(rows, "2017-06-30")).toEqual([]);
    expect(effectiveRows(rows, "2027-01-01").map((r) => r.key)).toEqual(["a", "c"]);
  });

  it("reads a Date on its IST calendar day", () => {
    // 2025-09-21T19:00Z is 22 Sep 00:30 IST.
    expect(rateDay(new Date("2025-09-21T19:00:00Z"))).toBe("2025-09-22");
    expect(effectiveRows(rows, new Date("2025-09-21T19:00:00Z")).map((r) => r.value.rate)).toEqual([5]);
  });

  it("refuses an invalid as-of date", () => {
    expect(() => rateDay("2026-02-30")).toThrow(/not a valid date/);
    expect(() => rateDay("10/12/2026")).toThrow(/not a valid date/);
  });
});

describe("India pack rate tables", () => {
  it("bundles exactly the tables the India pack declares, with unique (key, effectiveFrom)", () => {
    const pack = getBuiltInPack("IN");
    const declared = [...pack.taxEngines.indirect.rateTables, ...pack.taxEngines.withholding.rateTables, ...pack.payroll.rateTables].sort();
    const tables = listBuiltInRateTables().filter((t) => t.packId === "IN");
    expect(tables.map((t) => t.table).sort()).toEqual(declared);
    for (const t of tables) {
      const ids = t.rows.map((r) => `${r.key}@${r.effectiveFrom}`);
      expect(new Set(ids).size, t.table).toBe(ids.length);
      for (const r of t.rows) expect(r.effectiveFrom, `${t.table}:${r.key}`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it("applies rates by transaction date", () => {
    expect(builtInRates("IN", "gst_rates", "2026-12-10")).toHaveLength(27);
    expect(builtInRates("IN", "gst_rates", "2017-06-30")).toEqual([]);
    expect(builtInRates("IN", "tds_rates", "2026-03-31")).toEqual([]);
    expect(builtInRates("IN", "tds_rates", "2026-04-01").length).toBeGreaterThan(30);
    expect(builtInRates("US", "gst_rates")).toEqual([]);
    expect(resolveGstRate("6109", "goods", "2017-06-30")).toEqual([]);
    expect(resolveGstRate("6109", "goods", "2026-12-10").map((r) => r.igst)).toEqual([5, 12]);
  });

  it("stores payroll wage limits as integer paise", () => {
    for (const r of builtInRates<{ amountMinor?: number }>("IN", "payroll_statutory")) {
      if (r.value.amountMinor !== undefined) expect(Number.isInteger(r.value.amountMinor), r.key).toBe(true);
    }
  });
});
