/** §62.1.7 rounding (D17(5)): units, half away from zero, totals equal their rounded exact value, statement foots. */
import { describe, expect, it } from "vitest";
import { getAccountClass, type AccountClassId } from "@/lib/accounting/classes/registry";
import { presentLines, roundSteps, UNIT_STEPS } from "@/lib/accounting/statements/rounding";
import { fillTemplate, templatesForLayout } from "@/lib/accounting/statements/templates";
import type { Placement } from "@/lib/accounting/statements/placement";

const place = (classId: AccountClassId): Placement => ({
  accountId: classId, code: classId, name: classId, classId, classBasis: "stored", element: getAccountClass(classId).element,
  group: null, line: null, subLine: null, cashFlow: "NONE",
});

describe("roundSteps", () => {
  it("rounds half away from zero", () => {
    expect(roundSteps(150, 100)).toBe(2);
    expect(roundSteps(-150, 100)).toBe(-2);
    expect(roundSteps(149, 100)).toBe(1);
    expect(roundSteps(-49, 100)).toBe(0);
  });
});

describe("presentLines", () => {
  // Three asset leaves of 0.004 lakh-steps each round to 0 but sum to 0.012 → total rounds to 0.01.
  const bal = (m: Record<string, number>) => new Map(Object.entries(m));
  const { BS, PL } = templatesForLayout("IN-S3-DIV2");

  it("pushes the difference into the largest leaf, logs it, and keeps every total equal to its rounded exact value", () => {
    const balances = bal({ cash: 40_000, inventory: 45_000, prepaid: 40_000, borrowing: -1_25_000 });
    const filled = fillTemplate({ template: BS, placements: Object.keys(Object.fromEntries(balances)).map((c) => place(c as AccountClassId)), balances }).lines;
    const { presented, log } = presentLines(filled, "lakhs");
    // Exact: assets 125,000 paise = 0.0125 lakh → 0.01; leaves 0.004, 0.0045, 0.004 → 0, 0, 0.
    expect(presented.get("BS.A.T")).toBe(0.01);
    expect(presented.get("BS.EL.T")).toBe(0.01);
    expect(presented.get("BS.A2.a")).toBe(0.01); // inventory is the largest leaf
    expect(log).toEqual([{ totalLineId: "BS.A.T", leafLineId: "BS.A2.a", adjustmentUnits: 0.01 }]);
    // The statement foots: subtotals are sums of presented leaves.
    expect(presented.get("BS.A2.T")).toBe(0.01);
  });

  it("does not disturb an earlier total when fixing a later one (P&L: profit, then total comprehensive income)", () => {
    const balances = bal({ revenue: -1_00_40_000, other_expense: 40_000, oci_item: -40_000 });
    const filled = fillTemplate({ template: PL, placements: ["revenue", "other_expense", "oci_item"].map((c) => place(c as AccountClassId)), balances }).lines;
    const { presented, log } = presentLines(filled, "lakhs");
    // Profit 1,00,00,000 paise = 1.00 lakh; TCI 1.004 → 1.00. Revenue 1.004 → 1.00, expense 0.004 → 0, OCI 0.004 → 0.
    expect(presented.get("PL.XIII")).toBe(1);
    expect(presented.get("PL.XV")).toBe(1);
    expect(log.every((e) => e.totalLineId !== "PL.XV" || e.leafLineId === "PL.XIV")).toBe(true);
  });

  it("supports every unit", () => {
    for (const unit of Object.keys(UNIT_STEPS) as Array<keyof typeof UNIT_STEPS>) {
      const balances = bal({ cash: 123_456_789, share_capital: -123_456_789 });
      const filled = fillTemplate({ template: BS, placements: [place("cash"), place("share_capital")], balances }).lines;
      expect(presentLines(filled, unit).presented.get("BS.A.T"), unit).toBe(
        { rupees: 1_234_568, hundreds: 12_346, thousands: 1_234.57, lakhs: 12.35, crores: 0.12 }[unit],
      );
    }
  });
});
