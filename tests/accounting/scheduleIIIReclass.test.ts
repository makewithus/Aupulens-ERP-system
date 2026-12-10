/** §62.5.3 step 3 / AC-COA-AD-03: wrong-side balances and maturity splits at the reporting date (pure). */
import { describe, expect, it } from "vitest";
import { getAccountClass, type AccountClassId } from "@/lib/accounting/classes/registry";
import { reportingReclassifications } from "@/lib/accounting/statements/reclassify";
import { fillTemplate, templatesForLayout, type FilledLine } from "@/lib/accounting/statements/templates";
import type { Placement } from "@/lib/accounting/statements/placement";

const id = (n: number) => n.toString(16).padStart(24, "0");
const place = (n: number, classId: AccountClassId): Placement => ({
  accountId: id(n), code: String(n), name: `A${n}`, classId, classBasis: "stored", element: getAccountClass(classId).element,
  group: null, line: null, subLine: null, cashFlow: "NONE",
});
const amt = (lines: FilledLine[], lineId: string) => lines.find((l) => l.line_id === lineId)!.amountMinor;

describe("Schedule III reporting-date reclassifications", () => {
  const { BS } = templatesForLayout("IN-S3-DIV2");
  const placements = [place(1, "trade_payable"), place(2, "trade_receivable"), place(3, "bank"), place(4, "suspense"), place(5, "borrowing"), place(6, "provision"), place(7, "share_capital"), place(8, "tax_input"), place(9, "ppe")];
  // Vendor V1 owed 1,000; vendor V2 paid 300 in advance (debit) → account net credit 700.
  const balances = new Map([[id(1), -700_00], [id(2), 500_00], [id(3), -200_00], [id(4), 50_00], [id(5), -400_00], [id(6), -84_50], [id(7), -100_00], [id(8), -10_00], [id(9), 944_50]]);
  const partyBalances = new Map([[id(1), new Map([["V1", -1_000_00], ["V2", 300_00]])], [id(2), new Map([["C1", 600_00], ["C2", -100_00]])]]);

  it("AC-COA-AD-03: a vendor's debit balance shows under other current assets, not netted in trade payables", () => {
    const r = reportingReclassifications({ template: BS, placements, balances, partyBalances, currentPortions: { [id(5)]: 80_00, [id(6)]: 26_10 } });
    const filled = fillTemplate({ template: BS, placements, balances, splits: r.splits }).lines;
    expect(amt(filled, "BS.L2.c2")).toBe(1_000_00); // payables gross of the advance
    expect(amt(filled, "BS.L2.e")).toBe(100_00); // customer C2 credit
    expect(amt(filled, "BS.A2.b2")).toBe(600_00);
    expect(amt(filled, "BS.L2.a")).toBe(200_00 + 80_00); // overdrawn bank + loan current portion
    expect(amt(filled, "BS.A2.b3")).toBe(0);
    expect(amt(filled, "BS.A2.S")).toBe(50_00); // debit suspense
    expect(amt(filled, "BS.L2.S")).toBe(0);
    expect(amt(filled, "BS.L1.a")).toBe(320_00);
    expect(amt(filled, "BS.L1.e")).toBe(58_40); // provision non-current part
    expect(amt(filled, "BS.L2.f")).toBe(26_10);
    // Other current assets: vendor advance 300 + the wrong-side tax input stays where it is (unexplained, flagged).
    expect(amt(filled, "BS.A2.d")).toBe(300_00 - 10_00);
    expect(filled.find((l) => l.line_id === "BS.A2.d")!.accounts!.find((a) => a.reclass)).toMatchObject({ accountId: id(1), amountMinor: 300_00, partyIds: ["V2"] });
    const totals = filled.filter((l) => l.kind === "TOTAL");
    expect(totals[0].amountMinor).toBe(totals[1].amountMinor);
    expect(r.unexplained).toEqual([id(8)]);
    expect(r.reclassified.map((x) => x.accountId).sort()).toEqual([id(1), id(2), id(3), id(4)]);
  });

  it("explanations clear COA-AD-V04; missing and invalid current portions are reported", () => {
    const r = reportingReclassifications({ template: BS, placements, balances, partyBalances, currentPortions: { [id(5)]: 500_00, [id(7)]: 1 }, explanations: { [id(8)]: "GST credit reversal pending" } });
    expect(r.unexplained).toEqual([]);
    expect(r.explained).toEqual([id(8)]);
    expect(r.maturityMissing).toEqual([id(6)]);
    expect(r.maturityInvalid.sort()).toEqual([id(5), id(7)]);
  });

  it("with no party detail the account-level wrong side still moves", () => {
    const r = reportingReclassifications({ template: BS, placements: [place(1, "trade_payable")], balances: new Map([[id(1), 40_00]]) });
    expect(r.splits.get(id(1))).toEqual([expect.objectContaining({ lineId: "BS.A2.d", amountMinor: 40_00 })]);
  });

  it("Division I places them on its own lines", () => {
    const { BS: BS1 } = templatesForLayout("IN-S3-DIV1");
    const r = reportingReclassifications({ template: BS1, placements, balances, partyBalances });
    const filled = fillTemplate({ template: BS1, placements, balances, splits: r.splits }).lines;
    expect(amt(filled, "BS1.A2.e")).toBe(300_00);
    expect(amt(filled, "BS1.L2.a")).toBe(200_00);
    expect(amt(filled, "BS1.A2.S")).toBe(50_00);
  });
});
