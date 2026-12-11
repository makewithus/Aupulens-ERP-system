import { describe, expect, it } from "vitest";
import { expandPostingRule, evaluateCondition, evaluateNumericExpr, RuleEvaluatorError } from "@/lib/accounting/ruleEvaluator";
import { DEFAULT_POSTING_RULES } from "@/lib/accounting/seedPostingRules";

const billRule = DEFAULT_POSTING_RULES.find((r) => r.eventType === "purchase.bill.approved")!;

describe("ruleEvaluator (LED-04 pure declarative engine)", () => {
  it("expands FTG G3 intra-state ₹1,18,000 bill (1,00,000 + CGST 9,000 + SGST 9,000)", () => {
    const res = expandPostingRule(billRule, {
      docNumber: "BILL-G3",
      partnerId: "507f1f77bcf86cd799439011",
      total: 118000,
      lines: [
        { accountId: "acc-exp", taxable: 100000, description: "Office equipment", dims: { branchId: "br-1" } },
      ],
      taxes: [
        { kind: "CGST", amount: 9000, itcEligible: true, rate: 9, base: 100000 },
        { kind: "SGST", amount: 9000, itcEligible: true, rate: 9, base: 100000 },
      ],
    });

    expect(res.matched).toBe(true);
    expect(res.lines).toHaveLength(4);
    expect(res.lines.map((l) => [l.side, l.account, l.amountMinor, l.label])).toEqual([
      ["D", { kind: "fromPayload", value: "acc-exp" }, 10000000, "Office equipment"],
      ["D", { kind: "byRole", value: "gst_input_CGST" }, 900000, "Input CGST"],
      ["D", { kind: "byRole", value: "gst_input_SGST" }, 900000, "Input SGST"],
      ["C", { kind: "byRole", value: "ap_control" }, 11800000, "Bill BILL-G3"],
    ]);
    expect(res.lines[0].dimensions).toEqual({ branchId: "br-1" });
    expect(res.lines[3].partnerId).toBe("507f1f77bcf86cd799439011");
  });

  it("expands FTG G4 TDS 194-I ₹60,000 with 10% TDS vs ₹25,000 without TDS", () => {
    const above = expandPostingRule(billRule, {
      docNumber: "RENT-60K",
      partnerId: "507f1f77bcf86cd799439011",
      total: 60000,
      lines: [{ accountId: "acc-rent", taxable: 60000, description: "Monthly rent" }],
      tds: { section: "194I", amount: 6000, rate: 10, base: 60000, threshold: 50000 },
    });
    expect(above.lines.map((l) => [l.side, l.account, l.rupees])).toEqual([
      ["D", { kind: "fromPayload", value: "acc-rent" }, 60000],
      ["C", { kind: "byRole", value: "tds_payable" }, 6000],
      ["C", { kind: "byRole", value: "ap_control" }, 54000],
    ]);

    const below = expandPostingRule(billRule, {
      docNumber: "RENT-25K",
      partnerId: "507f1f77bcf86cd799439011",
      total: 25000,
      lines: [{ accountId: "acc-rent", taxable: 25000, description: "Monthly rent" }],
      tds: { section: "194I", amount: 0, rate: 10, base: 25000, threshold: 50000 },
    });
    expect(below.lines.map((l) => [l.side, l.account, l.rupees])).toEqual([
      ["D", { kind: "fromPayload", value: "acc-rent" }, 25000],
      ["C", { kind: "byRole", value: "ap_control" }, 25000],
    ]);
  });

  it("routes ineligible ITC taxes to taxes[].expenseAccountId", () => {
    const res = expandPostingRule(billRule, {
      docNumber: "BILL-NOITC",
      partnerId: "p1",
      total: 1180,
      lines: [{ accountId: "acc-exp", taxable: 1000, description: "Catering" }],
      taxes: [{ kind: "IGST", amount: 180, itcEligible: false, expenseAccountId: "acc-food" }],
    });
    expect(res.lines.map((l) => [l.side, l.account, l.rupees, l.label])).toEqual([
      ["D", { kind: "fromPayload", value: "acc-exp" }, 1000, "Catering"],
      ["D", { kind: "fromPayload", value: "acc-food" }, 180, "Ineligible ITC IGST"],
      ["C", { kind: "byRole", value: "ap_control" }, 1180, "Bill BILL-NOITC"],
    ]);
  });

  it("evaluates conditions safely and blocks prototype traversal or division by zero", () => {
    expect(evaluateCondition("total > 100 && !isExempt", { payload: { total: 200, isExempt: false } })).toBe(true);
    expect(evaluateCondition("tds.amount > 0 || fallback == true", { payload: { tds: { amount: 0 }, fallback: false } })).toBe(false);
    expect(evaluateNumericExpr("(total - tds.amount) * 0.5", { payload: { total: 1000, tds: { amount: 200 } } })).toBe(400);
    expect(() => evaluateNumericExpr("__proto__.polluted", { payload: {} })).toThrow(RuleEvaluatorError);
    expect(() => evaluateNumericExpr("100 / 0", { payload: {} })).toThrow(RuleEvaluatorError);
  });
});

