import { describe, expect, it } from "vitest";
import {
  ACCOUNT_CREATE_FIELDS,
  AccountRuleError,
  assertDeletable,
  assertParentFits,
  checkAccountUpdate,
  pick,
  resolveAccountClass,
} from "@/lib/accounting/accountRules";

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof AccountRuleError ? e.code : "OTHER";
  }
  return null;
};

describe("account rules (ACC-02, ACC-03)", () => {
  it("AT-11 an account with no class and no type that implies one is rejected", () => {
    expect(code(() => resolveAccountClass(undefined, null))).toBe("ACCOUNT_CLASS_REQUIRED");
    expect(code(() => resolveAccountClass("banana", "other_expense"))).toBe("INVALID_ACCOUNT_CLASS");
    expect(resolveAccountClass(undefined, "other_expense")).toBe("other_expense");
    expect(resolveAccountClass("bank", "other_expense")).toBe("bank");
  });

  it("AT-18 only allow-listed fields pass", () => {
    const body = { accountName: "Rent", tenantId: "other", _id: "x", createdBy: "y", isLocked: false, isSystemSeeded: true };
    expect(pick(body, ACCOUNT_CREATE_FIELDS)).toEqual({ accountName: "Rent" });
  });

  it("a child must sit under a parent of the same element", () => {
    expect(code(() => assertParentFits("other_expense", "employee_cost"))).toBeNull();
    expect(code(() => assertParentFits("other_expense", "share_capital"))).toBe("PARENT_MISMATCH");
    expect(code(() => assertParentFits("other_expense", null))).toBeNull();
  });

  it("AT-15 class cannot change once the account has lines", () => {
    const current = { accountClass: "other_expense" as const, hasLines: true, balanceMinor: 100 };
    expect(code(() => checkAccountUpdate({ accountClass: "share_capital" }, current, "share_capital"))).toBe("CLASS_LOCKED");
    expect(code(() => checkAccountUpdate({ accountName: "Office rent" }, current, "other_expense"))).toBeNull();
    expect(code(() => checkAccountUpdate({ accountClass: "share_capital" }, { ...current, hasLines: false }, "share_capital"))).toBeNull();
  });

  it("AT-17 a locked system account keeps everything but its name and notes", () => {
    const locked = { isLocked: true, accountClass: "trade_receivable" as const, hasLines: false, balanceMinor: 0 };
    expect(code(() => checkAccountUpdate({ isLocked: false } as any, locked, "trade_receivable"))).toBe("ACCOUNT_LOCKED");
    expect(code(() => checkAccountUpdate({ isActive: false }, locked, "trade_receivable"))).toBe("ACCOUNT_LOCKED");
    expect(code(() => checkAccountUpdate({ accountName: "Debtors" }, locked, "trade_receivable"))).toBeNull();
  });

  it("deactivation needs a zero balance", () => {
    const current = { accountClass: "bank" as const, hasLines: true, balanceMinor: 5_00 };
    expect(code(() => checkAccountUpdate({ isActive: false }, current, "bank"))).toBe("ACCOUNT_HAS_BALANCE");
    expect(code(() => checkAccountUpdate({ isActive: false }, { ...current, balanceMinor: 0 }, "bank"))).toBeNull();
  });

  it("AT-16 an account with lines, or a locked one, cannot be deleted", () => {
    expect(code(() => assertDeletable({}, 3))).toBe("ACCOUNT_HAS_LINES");
    expect(code(() => assertDeletable({ isLocked: true }, 0))).toBe("ACCOUNT_LOCKED");
    expect(code(() => assertDeletable({}, 0))).toBeNull();
  });
});
