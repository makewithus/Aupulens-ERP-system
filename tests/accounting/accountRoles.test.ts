/**
 * ACC-08: the account-role table itself (PRD §66.4). Every role needs a real §67 class, and the roles the
 * owner mapped on 2026-12-06 carry those classes. DB behaviour is in accountRoles.testdb.test.ts.
 */
import { describe, it, expect } from "vitest";
import { ACCOUNT_ROLES } from "@/lib/accounting/accountRoles";
import { getAccountClass, isAccountClassId } from "@/lib/accounting/classes/registry";
import { GST_INPUT_ROLES, GST_OUTPUT_ROLES } from "@/lib/accounting/gst";

describe("account role table", () => {
  it("every role names an existing posting class (never group)", () => {
    for (const [role, def] of Object.entries(ACCOUNT_ROLES)) {
      expect(isAccountClassId(def.accountClass), role).toBe(true);
      expect(def.accountClass, role).not.toBe("group");
      expect(getAccountClass(def.accountClass).id, role).toBe(def.accountClass);
    }
  });

  it("uses the §67 classes decided by the owner (2026-12-06)", () => {
    const cls = (role: keyof typeof ACCOUNT_ROLES) => ACCOUNT_ROLES[role].accountClass;
    expect(cls("cogs")).toBe("material_cost");
    expect(cls("salary_payable")).toBe("employee_payable");
    expect(cls("statutory_payable")).toBe("tax_output");
    expect(cls("rounding")).toBe("other_expense");
    expect(cls("grni")).toBe("accrued_expense");
    expect(cls("inventory_change")).toBe("inventory_change");
    expect(cls("ar_control")).toBe("trade_receivable");
    expect(cls("ap_control")).toBe("trade_payable");
  });

  it("covers the ACC-08 ticket's roles and GST by head", () => {
    for (const role of [
      "default_revenue", "ar_control", "ap_control", "inventory", "cash", "rounding", "suspense", "retained_earnings",
      "accumulated_depreciation", "gst_output", ...Object.values(GST_INPUT_ROLES), ...Object.values(GST_OUTPUT_ROLES),
    ]) {
      expect(ACCOUNT_ROLES, role).toHaveProperty(role);
    }
  });

  it("never fills inventory_change, rounding or suspense from a legacy code (no legacy chart has them)", () => {
    expect(ACCOUNT_ROLES.inventory_change.legacy).toEqual([]);
    expect(ACCOUNT_ROLES.rounding.legacy).toEqual([]);
    expect(ACCOUNT_ROLES.suspense.legacy).toEqual([]);
  });
});
