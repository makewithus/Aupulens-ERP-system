import { describe, expect, it } from "vitest";
import { inferAccountClass } from "@/lib/accounting/classes/inferFromLegacy";
import { classDerivedFields, legacyFallbackFields } from "@/lib/accounting/classes/accountFields";

// ACC-02 / ACC-07: legacy type → account class.

const BROAD = new Set(["Sales Revenue", "Bank Current Account", "Owner's Capital", "Bank Charges", "Mortgages", "Courier"]);

describe("inferAccountClass", () => {
  it.each([
    // legacy account_type enum (coa-seeder.ts), exact
    [{ account_type: "asset_receivable", name: "Accounts Receivable" }, "trade_receivable", "type"],
    [{ account_type: "liability_payable", name: "Accounts Payable" }, "trade_payable", "type"],
    [{ account_type: "expense_depreciation", name: "Depreciation" }, "depreciation_expense", "type"],
    [{ account_type: "income", name: "Sales Revenue" }, "revenue", "type"],
    // legacy enum, refined by name
    [{ account_type: "asset_cash", name: "Cash in Hand" }, "cash", "name"],
    [{ account_type: "asset_cash", name: "Bank Current Account" }, "bank", "type"],
    [{ account_type: "asset_current", name: "Stock/Inventory Account" }, "inventory", "name"],
    [{ account_type: "asset_current", name: "CGST Input Credit" }, "tax_input", "name"],
    [{ account_type: "liability_current", name: "IGST Output Tax Payable" }, "tax_output", "name"],
    [{ account_type: "liability_current", name: "Net Salary Payable" }, "employee_payable", "name"],
    [{ account_type: "asset_fixed", name: "Accumulated Depreciation - Computers" }, "accumulated_depreciation", "name"],
    [{ account_type: "equity", name: "Retained Earnings" }, "retained_earnings", "name"],
    [{ account_type: "equity", name: "Owner's Capital" }, "share_capital", "type"],
    [{ account_type: "expense", name: "Salary Expense" }, "employee_cost", "name"],
    [{ account_type: "expense", name: "Bank Charges" }, "other_expense", "type"],
    // AccountType name / segment (coa-feature-seeder.ts and the new accounts screen)
    [{ typeName: "Accounts Payable", typeSegment: "Other Current Liability" }, "trade_payable", "type"],
    [{ typeName: "Stock", name: "Finished Goods" }, "inventory", "type"],
    [{ typeName: "Other Current Liability", name: "TDS Payable" }, "tax_output", "name"],
    [{ typeName: "Non Current Liability", name: "Mortgages" }, "borrowing", "type"],
    [{ typeName: "Cost Of Goods Sold", name: "Labor" }, "material_cost", "type"],
    [{ typeName: "Custom type", typeSegment: "Expense", name: "Courier" }, "other_expense", "type"],
  ])("%o → %s", (input, expected, source) => {
    const result = inferAccountClass(input);
    expect(result).toMatchObject({ accountClass: expected, source });
    // ACC-07: a bucket default that no name rule refined is marked broad (reported with lower confidence)
    expect(result?.broad).toBe(BROAD.has(String((input as { name?: string }).name)) || undefined);
  });

  it("returns null when nothing carries meaning, so a person must choose", () => {
    expect(inferAccountClass({ account_type: "off_balance", name: "Anything" })).toBeNull();
    expect(inferAccountClass({ name: "Test Courier Expense" })).toBeNull();
    expect(inferAccountClass({ typeName: "Banana" })).toBeNull();
  });
});

describe("class-derived account fields", () => {
  it("derives the profile from the registry", () => {
    expect(classDerivedFields("trade_payable")).toMatchObject({
      nature: "PERSONAL", element: "LIABILITY", normalBalance: "CREDIT", controlRole: "AP", partyType: "vendor",
      manualPosting: "ADJUSTMENT_ONLY", isPosting: true,
    });
  });

  it("fills the legacy statement group, and the contra side for contra classes", () => {
    expect(legacyFallbackFields("other_expense")).toEqual({ internal_group: "expense" });
    expect(legacyFallbackFields("accumulated_depreciation")).toEqual({
      internal_group: "asset", is_contra_account: true, normal_balance: "credit",
    });
    expect(legacyFallbackFields("group")).toEqual({ internal_group: undefined });
  });
});
