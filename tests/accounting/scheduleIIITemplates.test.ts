/** §62.1 / D17(1)(2): Schedule III templates as pack data, registry mapping, AC-STM-02 (pure). */
import { describe, expect, it } from "vitest";
import { ACCOUNT_CLASS_IDS, IND_AS_ONLY_CLASSES, TEMPLATE_LAYOUT_IDS, getAccountClass, type AccountClassId } from "@/lib/accounting/classes/registry";
import { fillTemplate, listTemplates, templatesForLayout, withRegistryClasses, type FilledLine } from "@/lib/accounting/statements/templates";
import type { Placement } from "@/lib/accounting/statements/placement";

const place = (accountId: string, classId: AccountClassId | null): Placement => ({
  accountId,
  code: accountId,
  name: `Account ${accountId}`,
  classId,
  classBasis: classId ? "stored" : "unmapped",
  element: classId ? getAccountClass(classId).element : null,
  group: null,
  line: null,
  subLine: null,
  cashFlow: "NONE",
});
const amount = (lines: FilledLine[], id: string) => lines.find((l) => l.line_id === id)!.amountMinor;

describe("Schedule III templates", () => {
  it("are generated from the registry (run scripts/statements/generate-templates.ts after a registry change)", () => {
    for (const t of listTemplates()) expect(t, t.templateId).toEqual(withRegistryClasses(t));
  });

  it("are well-formed trees: unique ids, parents first, formulas name real lines", () => {
    for (const t of listTemplates()) {
      const seen = new Set<string>();
      for (const l of t.lines) {
        expect(seen.has(l.line_id), `${t.templateId} ${l.line_id} duplicated`).toBe(false);
        if (l.parent) expect(seen.has(l.parent), `${t.templateId} ${l.line_id} parent`).toBe(true);
        seen.add(l.line_id);
        expect(Boolean(l.formula), `${t.templateId} ${l.line_id} formula`).toBe(l.kind === "SUBTOTAL" || l.kind === "TOTAL");
        if (l.kind === "LEAF") expect(l.sign, `${t.templateId} ${l.line_id} sign`).toMatch(/^(natural|reversed)$/);
      }
      for (const l of t.lines.filter((x) => x.formula)) {
        for (const m of l.formula!.matchAll(/sum\(([^)]+)\)|([A-Z0-9.]+)/g)) expect(seen.has(m[1] ?? m[2]), `${t.templateId} ${l.line_id} → ${m[0]}`).toBe(true);
      }
    }
  });

  it("place every class on exactly one leaf per layout, in the statement its element belongs to", () => {
    for (const layout of TEMPLATE_LAYOUT_IDS) {
      const { BS, PL } = templatesForLayout(layout);
      for (const c of ACCOUNT_CLASS_IDS.filter((x) => x !== "group")) {
        const pl = getAccountClass(c).element === "INCOME" || getAccountClass(c).element === "EXPENSE";
        const hits = (pl ? PL : BS).lines.filter((l) => l.classes?.includes(c));
        expect(hits.length, `${layout} ${c}`).toBe(1);
        expect((pl ? BS : PL).lines.some((l) => l.classes?.includes(c)), `${layout} ${c} in both`).toBe(false);
      }
    }
  });
});

describe("AC-STM-02: same ledger in Division I and Division II", () => {
  // A balanced closing trial balance (debit-positive paise) touching every non-group class.
  const balances = new Map<string, number>([
    ["cash", 5_00_000_00], ["bank", 20_00_000_00], ["trade_receivable", 12_00_000_00], ["ecl_allowance", -50_000_00],
    ["advance_to_supplier", 1_00_000_00], ["prepaid", 40_000_00], ["accrued_income", 10_000_00], ["other_receivable", 25_000_00],
    ["tax_input", 3_00_000_00], ["inventory", 8_00_000_00], ["investment", 2_00_000_00], ["ppe", 30_00_000_00],
    ["accumulated_depreciation", -6_00_000_00], ["cwip", 1_50_000_00], ["intangible", 75_000_00],
    ["intangible_under_development", 25_000_00], ["right_of_use_asset", 1_20_000_00], ["investment_property", 3_00_000_00],
    ["deposit", 60_000_00], ["loan_given", 50_000_00], ["intercompany", 40_000_00],
    ["deferred_tax_asset", 20_000_00], ["trade_payable", -9_00_000_00], ["capital_creditor", -1_50_000_00],
    ["customer_advance", -1_00_000_00], ["tax_output", -2_50_000_00], ["current_tax", -75_000_00],
    ["employee_payable", -80_000_00], ["accrued_expense", -45_000_00], ["deposit_received", -60_000_00], ["provision", -30_000_00],
    ["borrowing", -10_00_000_00], ["lease_liability", -4_00_000_00], ["deferred_tax_liability", -15_000_00],
    ["share_capital", -25_00_000_00], ["drawings", 0], ["reserves", -5_00_000_00], ["retained_earnings", -10_00_000_00],
    ["dividend", 1_00_000_00], ["opening_difference", 0], ["suspense", -5_000_00],
    // P&L closing balances (profit not yet closed) and OCI.
    ["revenue", -60_00_000_00], ["other_income", -1_00_000_00], ["material_cost", 30_00_000_00], ["inventory_change", -1_00_000_00],
    ["employee_cost", 10_00_000_00], ["finance_cost", 1_00_000_00], ["depreciation_expense", 2_00_000_00],
    ["other_expense", 6_00_000_00], ["tax_expense", 2_00_000_00], ["exceptional_item", 50_000_00], ["oci_item", -1_00_000_00],
  ]);
  const plug = [...balances.values()].reduce((s, x) => s + x, 0);
  balances.set("unclassified", -plug); // an account with no class keeps the ledger balanced (S3-V-001 fails on it)
  const placements = [...balances.keys()].map((id) => place(id, id === "unclassified" ? null : (id as AccountClassId)));

  const fill = (layout: "IN-S3-DIV2" | "IN-S3-DIV1", s: "BS" | "PL") =>
    fillTemplate({ template: templatesForLayout(layout)[s], placements, balances });

  it("balance sheet totals are equal across divisions and each side balances (S3-V-002)", () => {
    const d2 = fill("IN-S3-DIV2", "BS");
    const d1 = fill("IN-S3-DIV1", "BS");
    expect(amount(d2.lines, "BS.A.T")).toBe(amount(d2.lines, "BS.EL.T"));
    expect(amount(d1.lines, "BS1.A.T")).toBe(amount(d1.lines, "BS1.EL.T"));
    expect(amount(d1.lines, "BS1.A.T")).toBe(amount(d2.lines, "BS.A.T"));
    expect(amount(d2.lines, "BS.A.T")).toBeGreaterThan(0);
    expect(d2.unplacedAccountIds).toEqual([]);
    expect(d1.unplacedAccountIds).toEqual([]);
    expect(d2.unmappedAccountIds).toEqual(["unclassified"]);
  });

  it("flags Ind AS-only accounts in Division I only", () => {
    expect(fill("IN-S3-DIV2", "BS").indAsOnlyAccountIds).toEqual([]);
    expect(fill("IN-S3-DIV1", "BS").indAsOnlyAccountIds.sort()).toEqual(["lease_liability", "oci_item", "right_of_use_asset"]);
    expect(fill("IN-S3-DIV1", "PL").indAsOnlyAccountIds).toEqual([...IND_AS_ONLY_CLASSES].filter((c) => c === "oci_item"));
  });

  it("profit is the same in both divisions; OCI is outside Division I profit", () => {
    const d2 = fill("IN-S3-DIV2", "PL").lines;
    const d1 = fill("IN-S3-DIV1", "PL").lines;
    // Income 61L, expenses 48L (incl. -1L inventory change), exceptional 0.5L, tax 2L → profit 10.5L.
    expect(amount(d2, "PL.XIII")).toBe(10_50_000_00);
    expect(amount(d1, "PL1.XI")).toBe(10_50_000_00);
    expect(amount(d2, "PL.XV")).toBe(11_50_000_00);
    expect(amount(d1, "PL1.M")).toBe(1_00_000_00);
  });

  it("an override moves an account to another leaf without changing totals", () => {
    const template = templatesForLayout("IN-S3-DIV2").BS;
    const moved = fillTemplate({ template, placements, balances, overrides: new Map([["investment", "BS.A2.b1"]]) }).lines;
    expect(amount(moved, "BS.A2.b1")).toBe(2_00_000_00);
    expect(amount(moved, "BS.A1.h1")).toBe(0);
    expect(amount(moved, "BS.A.T")).toBe(amount(fill("IN-S3-DIV2", "BS").lines, "BS.A.T"));
  });
});
