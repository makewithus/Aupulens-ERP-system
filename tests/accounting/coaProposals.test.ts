/** §62.3 / §62.5.2 AC-COA-AD-01 (coa.propose_chart) and AC-COA-AD-02 (coa.classify_account): deterministic, no model call. */
import { describe, expect, it } from "vitest";
import { classifyAccountName } from "@/lib/accounting/classes/classificationRules";
import { CoaProposalError, proposeChart, readChartFacts } from "@/lib/accounting/coaProposals";
import { AccountRuleError, accountErrorResponse } from "@/lib/accounting/accountLifecycle";

const ROU_CODES = ["120510", "220210", "820210"];

describe("coa.propose_chart (AC-COA-AD-01)", () => {
  const facts = readChartFacts({ description: "trading company, Maharashtra and Gujarat, GST registered, holds stock" });
  const chart = proposeChart(facts, new Set(["110110"]));
  const names = chart.accounts.map((a) => a.name);

  it("reads the facts from the description", () => {
    expect(facts).toEqual({ archetype: "TRADING", holdsStock: true, gstStates: ["Gujarat", "Maharashtra"], indAs: false, proprietorship: false });
    expect(chart.layout).toBe("IN-S3-DIV1");
  });

  it("proposes stock, purchases, changes in inventories and two-state GST accounts, and no ROU accounts", () => {
    expect(names).toEqual(expect.arrayContaining(["Stock-in-trade", "Purchases of stock-in-trade", "Changes in inventories"]));
    for (const head of ["CGST", "SGST", "IGST"]) for (const side of ["input", "output"]) for (const state of ["Gujarat", "Maharashtra"]) {
      expect(names).toContain(`GST ${side}: ${head} (${state})`);
    }
    expect(chart.accounts.some((a) => ROU_CODES.includes(a.code) || a.accountClass === "lease_liability")).toBe(false);
    expect(new Set(chart.accounts.map((a) => a.code)).size).toBe(chart.accounts.length);
  });

  it("gives every account a full taxonomy, a reason and a place in the zero-balance preview", () => {
    const placed = new Set(chart.preview.flatMap((s) => s.lines.flatMap((l) => ("accounts" in l ? l.accounts ?? [] : []))));
    for (const a of chart.accounts) {
      expect(a.element && a.subtype && a.reason && a.statementLines["IN-S3-DIV1"], a.code).toBeTruthy();
      expect(placed.has(a.code), a.code).toBe(true);
    }
    expect(chart.preview.every((s) => s.lines.every((l) => l.amountMinor === 0))).toBe(true);
    expect(chart.accounts.find((a) => a.code === "110110")?.exists).toBe(true);
  });

  it("adds ROU and lease accounts only under Ind AS", () => {
    const indAs = proposeChart(readChartFacts({ description: "listed SaaS company on Ind AS" }));
    expect(indAs.layout).toBe("IN-S3-DIV2");
    expect(indAs.accounts.map((a) => a.code)).toEqual(expect.arrayContaining(ROU_CODES));
  });

  it("refuses bad input", () => {
    const code = (input: object) => { try { readChartFacts(input); return null; } catch (e) { return (e as CoaProposalError).code; } };
    expect(code({ archetype: "NBFC_UNKNOWN" })).toBe("UNKNOWN_ARCHETYPE");
    expect(code({ facts: { holdsStock: "yes" } })).toBe("INVALID_FACTS");
    expect(code({ facts: { gstStates: ["Atlantis"] } })).toBe("INVALID_FACTS");
    expect(code({ description: "x".repeat(2001) })).toBe("INVALID_DESCRIPTION");
  });
});

describe("coa.classify_account (AC-COA-AD-02)", () => {
  it('proposes EXPENSE, NOMINAL, PL.IV.g for "Zoom subscription" with confidence and reasons', () => {
    const c = classifyAccountName("Zoom subscription");
    expect(c).toMatchObject({ element: "EXPENSE", traditionalClass: "NOMINAL", statementLines: { "IN-S3-DIV2": "PL.IV.g" } });
    expect(c!.confidence).toBeGreaterThan(0);
    expect(c!.reasons.length).toBeGreaterThan(0);
  });

  it("returns null when no rule fits, so a person chooses", () => {
    expect(classifyAccountName("Mystery")).toBeNull();
  });

  it("puts the proposal on the 422 that refuses an account with no class", () => {
    const res = accountErrorResponse(new AccountRuleError("ACCOUNT_CLASS_REQUIRED", 422, "x", { proposal: classifyAccountName("Zoom subscription") }));
    expect(res).toMatchObject({ status: 422, body: { code: "ACCOUNT_CLASS_REQUIRED", proposal: { statementLines: { "IN-S3-DIV2": "PL.IV.g" } } } });
  });
});
