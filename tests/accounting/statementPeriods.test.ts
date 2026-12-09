import { describe, expect, it } from "vitest";
import {
  budgetLabelRange,
  columnLabel,
  fiscalYearStartDay,
  isDay,
  priorPeriod,
  priorYear,
  splitRange,
} from "@/lib/accounting/statements/periods";
import { LINE_ORDER, classLineLabel, parseStatementPath, placeClass } from "@/lib/accounting/statements/placement";
import { decodeCellKey, encodeCellKey } from "@/lib/accounting/statements/engine";
import { getPeriodLabels } from "@/lib/accounting/budgetSegments";

describe("ACC-12 statement periods", () => {
  it("splits a range into months, Indian quarters and fiscal years, clipped to the range", () => {
    expect(splitRange("2026-04-15", "2026-06-10", "month")).toEqual([
      { from: "2026-04-15", to: "2026-04-30" },
      { from: "2026-05-01", to: "2026-05-31" },
      { from: "2026-06-01", to: "2026-06-10" },
    ]);
    expect(splitRange("2026-04-01", "2027-03-31", "quarter").map((r) => r.from)).toEqual(["2026-04-01", "2026-07-01", "2026-10-01", "2027-01-01"]);
    expect(splitRange("2026-02-01", "2026-05-31", "year")).toEqual([
      { from: "2026-02-01", to: "2026-03-31" },
      { from: "2026-04-01", to: "2026-05-31" },
    ]);
    expect(splitRange("2026-04-01", "2026-04-01", "total")).toEqual([{ from: "2026-04-01", to: "2026-04-01" }]);
  });

  it("shifts comparatives: prior year keeps month ends across leap years, prior period by months or days", () => {
    expect(priorYear({ from: "2028-02-01", to: "2028-02-29" })).toEqual({ from: "2027-02-01", to: "2027-02-28" });
    expect(priorYear({ from: "2027-02-01", to: "2027-02-28" })).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(priorPeriod({ from: "2026-04-01", to: "2026-06-30" })).toEqual({ from: "2026-01-01", to: "2026-03-31" });
    expect(priorPeriod({ from: "2026-03-01", to: "2026-03-31" })).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(priorPeriod({ from: "2026-04-10", to: "2026-04-19" })).toEqual({ from: "2026-03-31", to: "2026-04-09" });
  });

  it("reads every budget period label the budget form writes", () => {
    const fy = "Apr 2026 - Mar 2027";
    expect(getPeriodLabels(fy, "monthly").map((l) => budgetLabelRange(l, fy))).toContainEqual({ from: "2027-02-01", to: "2027-02-28" });
    expect(getPeriodLabels(fy, "quarterly").map((l) => budgetLabelRange(l, fy))).toEqual([
      { from: "2026-04-01", to: "2026-06-30" },
      { from: "2026-07-01", to: "2026-09-30" },
      { from: "2026-10-01", to: "2026-12-31" },
      { from: "2027-01-01", to: "2027-03-31" },
    ]);
    expect(budgetLabelRange(fy, fy)).toEqual({ from: "2026-04-01", to: "2027-03-31" });
    expect(budgetLabelRange("Someday", fy)).toBeNull();
  });

  it("validates days and labels columns", () => {
    expect(isDay("2026-02-29")).toBe(false);
    expect(isDay("2028-02-29")).toBe(true);
    expect(fiscalYearStartDay("2026-03-31")).toBe("2025-04-01");
    expect(fiscalYearStartDay("2026-04-01")).toBe("2026-04-01");
    expect(columnLabel({ from: "2026-04-01", to: "2026-04-30" }, "month")).toBe("Apr 2026");
    expect(columnLabel({ from: "2026-04-01", to: "2027-03-31" }, "year")).toBe("FY 2026-27");
  });
});

describe("ACC-12 placement from the class registry (§67.2b)", () => {
  it("parses Division II paths, keeping (net) and dropping descriptive brackets", () => {
    expect(parseStatementPath("BS › Current assets › Trade receivables")).toEqual({ statement: "BS", group: "Current assets", line: "Trade receivables", subLine: null });
    expect(parseStatementPath("BS › Equity › Other equity › Retained earnings")).toEqual({ statement: "BS", group: null, line: "Other equity", subLine: "Retained earnings" });
    expect(parseStatementPath("BS › Investments (current or non-current by term)")).toMatchObject({ group: null, line: "Investments" });
    expect(parseStatementPath("BS › Non-current assets › Deferred tax assets (net)")).toMatchObject({ line: "Deferred tax assets (net)" });
    expect(parseStatementPath("P&L › Other expenses (by subtype in the note)")).toMatchObject({ statement: "P&L", line: "Other expenses" });
  });

  it("nets contra classes into the line they reduce", () => {
    expect(placeClass("accumulated_depreciation")).toMatchObject({ element: "ASSET", group: "Non-current assets", line: "Property, plant and equipment" });
    expect(placeClass("ecl_allowance")).toMatchObject({ line: "Trade receivables" });
    expect(placeClass("dividend")).toMatchObject({ element: "EQUITY", line: "Other equity", subLine: "Retained earnings" });
    expect(placeClass("drawings")).toMatchObject({ line: "Equity share capital" });
    expect(classLineLabel("oci_item")).toBe("Other comprehensive income");
    expect(LINE_ORDER.get("Cash and cash equivalents")).toBeLessThan(LINE_ORDER.get("Trade receivables") as number);
  });

  it("round-trips a cell key", () => {
    const p = { v: 1 as const, s: "pl" as const, r: "pl.line.other_expenses", from: "2026-04-01", to: "2026-04-30", d: { departmentId: "D1" }, k: "actual" as const, rev: "ledger:4", map: "IN_DIV2@registry-v1" };
    expect(decodeCellKey(encodeCellKey(p))).toEqual(p);
    expect(decodeCellKey("not-a-key")).toBeNull();
  });
});
