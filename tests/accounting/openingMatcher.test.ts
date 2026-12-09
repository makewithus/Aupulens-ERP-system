/**
 * COA-08a (§67.5, CT-08; owner decisions D16.8/D16.9): trial-balance parsing and the deterministic matcher.
 * CT-08: 90% or more of the GT fixture lines map at confidence 0.9 or more, and the mapped rows balance.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import ExcelJS from "exceljs";
import base from "@/packs/in/coa/base.json";
import indAs from "@/packs/in/coa/ind-as.json";
import { getAccountClass } from "@/lib/accounting/classes/registry";
import {
  CONFIDENT, mapRow, mapTrialBalance, parseAmountMinor, parseTrialBalance, rowsFromCells, TrialBalanceParseError, type ChartAccount,
} from "@/lib/accounting/openingMatcher";

const FIXTURE = path.join(__dirname, "fixtures", "ct08-nimbus-tb-2026-03-31.csv");

/** The §67 base + Ind AS chart, plus the two accounts NIMBUS-IN adds before its opening (FDs, intangibles under development). */
const chart: ChartAccount[] = [
  ...(base as any).accounts, ...(indAs as any).add,
  { code: "123210", name: "Intangible assets under development", accountClass: "cwip" },
  { code: "110310", name: "Fixed deposits", accountClass: "bank" },
].map((a: any) => ({ id: `id-${a.code}`, code: a.code, name: a.name, classId: a.accountClass, element: getAccountClass(a.accountClass)?.element ?? null }));

describe("trial balance parsing", () => {
  it("reads Indian-format amounts, brackets, Dr/Cr suffixes and blanks", () => {
    expect(parseAmountMinor("1,23,456.78")).toBe(12_345_678);
    expect(parseAmountMinor("(500)")).toBe(-50_000);
    expect(parseAmountMinor("₹ 2,000 Dr")).toBe(200_000);
    expect(parseAmountMinor("")).toBe(0);
    expect(parseAmountMinor(12.345)).toBe(1235);
    expect(() => parseAmountMinor("abc")).toThrow(TrialBalanceParseError);
  });

  it("finds the header, splits '110210 Bank' names, skips totals, turns a negative debit into a credit", () => {
    const rows = rowsFromCells([
      ["NIMBUS-IN trial balance"],
      ["Particulars", "Dr", "Cr"],
      ["110210 Bank, current account", "1,000", ""],
      ["Sundry creditors", "-250", ""],
      ["", "", ""],
      ["Grand total", "1,000", "250"],
    ]);
    expect(rows).toEqual([
      { line: 3, code: "110210", name: "Bank, current account", debitMinor: 100_000, creditMinor: 0 },
      { line: 4, code: null, name: "Sundry creditors", debitMinor: 0, creditMinor: 25_000 },
    ]);
    expect(() => rowsFromCells([["Name", "Amount"]])).toThrow(/Debit and a Credit/);
  });

  it("reads the same rows from csv and xlsx; refuses other formats", async () => {
    const csv = await parseTrialBalance(readFileSync(FIXTURE), "tb.csv");
    expect(csv).toHaveLength(34);
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("TB");
    ws.addRow(["Code", "Account", "Debit", "Credit"]);
    for (const r of csv) ws.addRow([r.code, r.name, r.debitMinor / 100 || null, r.creditMinor / 100 || null]);
    const xlsx = await parseTrialBalance(Buffer.from(await wb.xlsx.writeBuffer()), "tb.xlsx");
    expect(xlsx.map(({ line: _l, ...r }) => r)).toEqual(csv.map(({ line: _l, ...r }) => r));
    await expect(parseTrialBalance(Buffer.from("x"), "tb.pdf")).rejects.toThrow(/COA-08b/);
  });
});

describe("CT-08 mapping on the GT fixture", () => {
  it("maps 90% or more of the lines at confidence 0.9 or more; debits equal credits", async () => {
    const rows = await parseTrialBalance(readFileSync(FIXTURE), "tb.csv");
    const debit = rows.reduce((s, r) => s + r.debitMinor, 0);
    expect(debit).toBe(rows.reduce((s, r) => s + r.creditMinor, 0));
    expect(debit).toBe(8_148_95_000_00);

    const { rows: mapped, confidentShare } = mapTrialBalance(rows, chart);
    expect(confidentShare).toBeGreaterThanOrEqual(0.9);
    const low = mapped.filter((m) => !m.accountId || m.confidence < CONFIDENT);
    // The two bundled lines need a person; everything else is placed.
    expect(low.map((m) => m.name)).toEqual(["Other current assets (prepaid, GST input, advances)", "Other income (interest 18.40; other 44.00)"]);
    expect(low.every((m) => m.reason && m.candidates.length > 0)).toBe(true);
    const by = (name: string) => mapped.find((m) => m.name === name)!;
    expect(by("Security deposits (non-current)")).toMatchObject({ accountId: "id-122110", confidence: 0.93 });
    expect(by("PPE gross block")).toMatchObject({ accountId: "id-120110", confidence: 0.95 });
    expect(by("Current tax liabilities (net)").accountId).toBe("id-214110");
    expect(by("Other income (interest 18.40; other 44.00)").candidates[0].code).toBe("420110");
  });

  it("a code whose account is of another element is flagged, not trusted", () => {
    const m = mapRow({ line: 1, code: "410110", name: "Trade payables", debitMinor: 0, creditMinor: 100 }, chart);
    expect(m.accountId).toBe("id-410110");
    expect(m.confidence).toBeLessThan(CONFIDENT);
    expect(m.reason).toMatch(/reads like liability/);
  });

  it("knows common Tally names and leaves the unknown unmapped", () => {
    expect(mapRow({ line: 1, code: null, name: "Sundry Debtors", debitMinor: 1, creditMinor: 0 }, chart)).toMatchObject({ accountId: "id-112110", confidence: 0.92 });
    expect(mapRow({ line: 1, code: null, name: "Cash", debitMinor: 1, creditMinor: 0 }, chart)).toMatchObject({ accountId: "id-110110" });
    expect(mapRow({ line: 1, code: null, name: "Zqx", debitMinor: 1, creditMinor: 0 }, chart)).toMatchObject({ accountId: null, confidence: 0 });
  });
});
