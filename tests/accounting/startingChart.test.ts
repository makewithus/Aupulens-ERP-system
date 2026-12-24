/**
 * COA-05a: checking and composing starting-chart files (§67.8), and the India pack itself
 * (packs/in/coa, §67.8 as decided by the client on 2026-12-06, D10).
 */
import { describe, it, expect } from "vitest";
import {
  checkChartRows, composeChart, inStartingChart, IN_COA_ADDITIONS, IN_COA_PACK, newCompanyChartRows, StartingChartError,
  type BaseChartFile, type InCoaAddition, type ChartAdditionFile,
} from "@/lib/accounting/startingChart";

const base: BaseChartFile = {
  id: "sample-base",
  version: 1,
  accounts: [
    { code: "110110", name: "Cash in hand", accountClass: "cash" },
    { code: "112110", name: "Trade receivables", accountClass: "trade_receivable" },
    { code: "310110", name: "Equity share capital", accountClass: "share_capital" },
    { code: "410110", name: "Sale of services", accountClass: "revenue" },
    { code: "410210", name: "Sale of products", accountClass: "revenue" },
    { code: "610310", name: "Rent", accountClass: "other_expense" },
  ],
};

describe("checkChartRows", () => {
  it("accepts rows whose class exists and whose code is 6 digits in the class block", () => {
    expect(checkChartRows(base.accounts)).toEqual([]);
  });

  it("reports every problem at once", () => {
    const problems = checkChartRows([
      { code: "610310", name: "Rent", accountClass: "other_expense" },
      { code: "610310", name: "Rent again", accountClass: "other_expense" },
      { code: "120110", name: "rent", accountClass: "ppe" },
      { code: "410110", name: "Sales", accountClass: "other_expense" },
      { code: "61031", name: "Short", accountClass: "other_expense" },
      { code: "610999", name: "Mystery", accountClass: "banana" },
      { code: "100000", name: "Assets", accountClass: "group" },
      { code: "610998", name: " ", accountClass: "other_expense" },
    ]);
    expect(problems).toEqual([
      "610310 Rent again: code used twice",
      "120110 rent: name used twice",
      "410110 Sales: code is not 6 digits in the other_expense block",
      "61031 Short: code is not 6 digits in the other_expense block",
      '610999 Mystery: unknown class "banana"',
      "100000 Assets: a group cannot be a seeded posting account",
      "610998: name is blank",
    ]);
  });

  it("refuses a blank or missing code, and trims codes before comparing", () => {
    const problems = checkChartRows([
      { code: "", name: "No code", accountClass: "other_expense" },
      { code: "   ", name: "Spaces", accountClass: "other_expense" },
      { code: undefined as unknown as string, name: "Missing", accountClass: "other_expense" },
      { code: " 610310 ", name: "Rent", accountClass: "other_expense" },
      { code: "610310", name: "Rent 2", accountClass: "other_expense" },
    ]);
    expect(problems).toEqual([
      "No code: code is blank",
      "Spaces: code is blank",
      "Missing: code is blank",
      "610310 Rent 2: code used twice",
    ]);
  });
});

describe("composeChart", () => {
  it("returns the base rows when there are no additions, without changing the input", () => {
    const rows = composeChart(base);
    expect(rows).toEqual(base.accounts);
    rows[0].name = "changed";
    expect(base.accounts[0].name).toBe("Cash in hand");
  });

  it("applies additions in order: remove, mark inactive, add", () => {
    const services: ChartAdditionFile = { id: "sample-services", version: 1, inactive: ["410210"] };
    const firm: ChartAdditionFile = {
      id: "sample-firm",
      version: 1,
      remove: ["310110"],
      add: [{ code: "310210", name: "Capital account", accountClass: "share_capital" }],
    };
    const rows = composeChart(base, [services, firm]);
    expect(rows.map((r) => r.code)).toEqual(["110110", "112110", "410110", "410210", "610310", "310210"]);
    expect(rows.find((r) => r.code === "410210")?.inactive).toBe(true);
    expect(rows.find((r) => r.code === "410110")?.inactive).toBeUndefined();
  });

  it("refuses an addition that names a code the chart does not have, or adds a clash", () => {
    const bad: ChartAdditionFile = {
      id: "sample-bad",
      version: 1,
      remove: ["999999"],
      inactive: ["888888"],
      add: [{ code: "610310", name: "Office rent", accountClass: "other_expense" }],
    };
    const error = (() => {
      try { composeChart(base, [bad]); } catch (e) { return e; }
    })();
    expect(error).toBeInstanceOf(StartingChartError);
    expect((error as StartingChartError).problems).toEqual([
      "sample-bad: removes 999999, which is not in the chart",
      "sample-bad: marks 888888 inactive, which is not in the chart",
      "610310 Office rent: code used twice",
    ]);
  });

  it("keeps one copy of a row two additions both add (510910 in Trading and Manufacturing)", () => {
    const row = { code: "510910", name: "Changes in inventories", accountClass: "inventory_change" };
    const trading: ChartAdditionFile = { id: "sample-trading", version: 1, add: [row] };
    const manufacturing: ChartAdditionFile = { id: "sample-mfg", version: 1, add: [{ ...row, code: " 510910 " }] };
    const rows = composeChart(base, [trading, manufacturing]);
    expect(rows.filter((r) => r.code === "510910")).toEqual([row]);
  });

  it("still refuses the same code added with a different name or class", () => {
    const a: ChartAdditionFile = { id: "a", version: 1, add: [{ code: "510910", name: "Changes in inventories", accountClass: "inventory_change" }] };
    const b: ChartAdditionFile = { id: "b", version: 1, add: [{ code: "510910", name: "Stock change", accountClass: "inventory_change" }] };
    expect(() => composeChart(base, [a, b])).toThrow("510910 Stock change: code used twice");
  });

  it("trims codes in remove and inactive lists", () => {
    const rows = composeChart(base, [{ id: "x", version: 1, remove: [" 310110"], inactive: ["410210 "] }]);
    expect(rows.some((r) => r.code === "310110")).toBe(false);
    expect(rows.find((r) => r.code === "410210")?.inactive).toBe(true);
  });
});

describe("India starting chart pack (packs/in/coa)", () => {
  const byCode = (rows: ReturnType<typeof inStartingChart>) => new Map(rows.map((r) => [r.code, r]));
  const additions = Object.keys(IN_COA_PACK.additions) as InCoaAddition[];

  it("the base chart is valid on its own", () => {
    const rows = inStartingChart();
    expect(rows).toHaveLength(71); // 67 original + 4 split PF/ESI/PT/LWF payables (211420..211450)
    expect(checkChartRows(rows)).toEqual([]);
  });

  it.each(additions)("base + %s composes", (id) => {
    expect(checkChartRows(inStartingChart([id]))).toEqual([]);
  });

  it.each([
    ["services", "proprietorship", "ind-as"],
    ["saas", "ind-as"],
    ["trading", "manufacturing", "proprietorship"],
    ["contractor", "services", "ind-as"],
  ] as InCoaAddition[][])("%s + %s (+ %s) compose", (...ids) => {
    expect(checkChartRows(inStartingChart(ids))).toEqual([]);
  });

  it("carries the §67.10 decisions: rounding, GRNI, deferred tax, dividend, OCI", () => {
    const base = byCode(inStartingChart());
    expect(base.get("619940")).toMatchObject({ name: "Rounding off", accountClass: "other_expense" });
    expect(base.get("124110")?.accountClass).toBe("deferred_tax_asset");
    expect(base.get("221110")?.accountClass).toBe("deferred_tax_liability");
    expect(base.get("319920")?.accountClass).toBe("dividend");
    expect(base.get("113320")?.accountClass).toBe("tax_input"); // advance tax
    expect(base.has("212320")).toBe(false); // GRNI only where goods are bought
    for (const id of ["trading", "manufacturing"] as InCoaAddition[]) {
      expect(byCode(inStartingChart([id])).get("212320")?.accountClass).toBe("accrued_expense");
    }
    const indAs = byCode(inStartingChart(["ind-as"]));
    expect(indAs.get("920110")?.accountClass).toBe("oci_item");
    expect(indAs.get("318110")).toMatchObject({ accountClass: "reserves", subtype: "OCI" });
  });

  it("a proprietorship swaps share capital and retained earnings for capital and drawings", () => {
    const rows = byCode(inStartingChart(["proprietorship"]));
    for (const code of ["310110", "319910", "319920"]) expect(rows.has(code)).toBe(false);
    expect(rows.get("310210")?.accountClass).toBe("share_capital");
    expect(rows.get("310220")?.accountClass).toBe("drawings");
  });

  it("services and trading each leave the other revenue line inactive", () => {
    expect(byCode(inStartingChart(["services"])).get("410210")?.inactive).toBe(true);
    expect(byCode(inStartingChart(["trading"])).get("410110")?.inactive).toBe(true);
  });

  it("a new company with the stock engine gets stock and GRNI accounts, whatever it chose, and loses no revenue line", () => {
    const on = { inventory: { enabled: true } };
    for (const pick of [undefined, ...IN_COA_ADDITIONS.map((a) => [a])]) {
      const rows = byCode(newCompanyChartRows(pick, on));
      expect(rows.get("212320")?.accountClass, String(pick)).toBe("accrued_expense");
      expect([...rows.values()].some((r) => r.accountClass === "inventory"), String(pick)).toBe(true);
    }
    expect(byCode(newCompanyChartRows(undefined, on)).get("410110")?.inactive).toBeFalsy();
    expect(newCompanyChartRows(["trading"], on)).toEqual(inStartingChart(["trading"]));
    expect(newCompanyChartRows(undefined, { inventory: { enabled: false } })).toEqual(inStartingChart());
  });

  it("a company that signs up as Manufacturing gets separate stock, work-in-progress and finished goods accounts", () => {
    const rows = byCode(newCompanyChartRows(undefined, { inventory: { enabled: true } }, "Manufacturing"));
    for (const code of ["114110", "114220", "114230"]) expect(rows.get(code)?.accountClass, code).toBe("inventory");
    expect(rows.get("410110")?.inactive).toBeFalsy();
    expect(byCode(newCompanyChartRows(undefined, { inventory: { enabled: true } }, "Services")).has("114220")).toBe(false);
  });
});
