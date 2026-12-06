import { describe, expect, it } from "vitest";
import {
  ACCOUNT_CLASSES,
  ACCOUNT_CLASS_IDS,
  inferLegacyAccountClass,
  isAccountClassId,
} from "@/lib/accounting/classes/registry";
import { guardJournal, type GuardAccount, type GuardContext, type GuardDraft } from "@/lib/accounting/postingGuard";

const acc = (id: string, accountClass: GuardAccount["accountClass"], extra: Partial<GuardAccount> = {}): GuardAccount => ({
  id,
  name: id,
  accountClass,
  isGroup: false,
  active: true,
  ...extra,
});

const ACCOUNTS = [
  acc("Capital", "share_capital", { balanceMinor: -50_000_00 }),
  acc("Salary", "employee_cost", { balanceMinor: 10_000_00 }),
  acc("Rent", "other_expense", { balanceMinor: 1_000_00 }),
  acc("Main Cash", "cash", { balanceMinor: 0 }),
  acc("HDFC", "bank", { balanceMinor: 0 }),
  acc("AR", "trade_receivable", { balanceMinor: 0 }),
  acc("AP", "trade_payable", { balanceMinor: 0 }),
  acc("Sales", "revenue", { balanceMinor: -100_000_00 }),
  acc("Equity group", "share_capital", { isGroup: true }),
  acc("Old courier", "other_expense", { active: false }),
  acc("Retained", "retained_earnings", { balanceMinor: 0 }),
];

const ctx = (extra: Partial<GuardContext> = {}): GuardContext => ({
  accounts: new Map(ACCOUNTS.map((a) => [a.id, a])),
  ...extra,
});

const manual = (lines: GuardDraft["lines"], extra: Partial<GuardDraft> = {}): GuardDraft => ({
  date: "2026-12-05",
  origin: "manual",
  createdBy: "u1",
  lines,
  ...extra,
});

const rules = (r: ReturnType<typeof guardJournal>) => ({
  hard: r.violations.map((v) => v.rule).sort(),
  soft: r.flags.map((f) => f.rule).sort(),
});

describe("account class registry (ACC-01)", () => {
  it("every class has an element, nature, normal balance, code block and year-end rule", () => {
    for (const id of ACCOUNT_CLASS_IDS) {
      const c = ACCOUNT_CLASSES[id];
      expect(c.id).toBe(id);
      expect(c.element).toBeTruthy();
      expect(c.nature).toBeTruthy();
      expect(c.normalBalance).toBeTruthy();
      expect(c.codeBlocks.every((b) => /^\d{2}$/.test(b))).toBe(true);
      expect(c.yearEnd).toBeTruthy();
      if (c.contraOf) expect(isAccountClassId(c.contraOf)).toBe(true);
    }
  });

  it("P&L classes close at year end; balance-sheet classes carry forward or must be zero", () => {
    for (const id of ACCOUNT_CLASS_IDS) {
      const c = ACCOUNT_CLASSES[id];
      if (c.element === "INCOME" || c.element === "EXPENSE") expect(c.yearEnd).toBe(id === "oci_item" ? "CLOSE_TO_OCI_RESERVE" : "CLOSE_TO_RETAINED_EARNINGS");
      if (c.nature === "SYSTEM") expect(c.yearEnd).toBe("MUST_BE_ZERO");
    }
  });

  it("maps legacy account types and segments to classes", () => {
    expect(inferLegacyAccountClass({ account_type: "asset_receivable" })).toBe("trade_receivable");
    expect(inferLegacyAccountClass({ account_type: "asset_cash", name: "Main Cash" })).toBe("cash");
    expect(inferLegacyAccountClass({ account_type: "asset_cash", name: "HDFC Bank" })).toBe("bank");
    expect(inferLegacyAccountClass({ account_type: "expense", name: "Salaries" })).toBe("employee_cost");
    expect(inferLegacyAccountClass({ segment: "Expense", name: "Claude Test Courier Expense" })).toBe("other_expense");
    expect(inferLegacyAccountClass({ segment: "Other Current Liability", name: "Accounts Payable" })).toBe("trade_payable");
    expect(inferLegacyAccountClass({ segment: "Banana" })).toBeNull();
    expect(inferLegacyAccountClass({ account_type: "off_balance" })).toBeNull();
  });
});

describe("guardJournal acceptance tests AT-01..AT-10 (ACC-04)", () => {
  it("AT-01 Dr Capital / Cr Salary: soft S-02, needs review until a second user acknowledges", () => {
    const draft = manual([
      { accountId: "Capital", debit: 5000 },
      { accountId: "Salary", credit: 5000 },
    ]);
    const r = guardJournal(draft, ctx());
    expect(r.ok).toBe(true);
    expect(rules(r).soft).toContain("S-02");
    expect(r.needsReview).toBe(true);

    const self = guardJournal({ ...draft, acknowledgements: [{ rule: "S-02", reason: "reversal", by: "u1" }] }, ctx());
    expect(self.needsReview).toBe(true);
    const second = guardJournal({ ...draft, acknowledgements: [{ rule: "S-02", reason: "reversal of JV/12", by: "u2" }] }, ctx());
    expect(second.needsReview).toBe(false);
  });

  it("AT-02 one line with both a debit and a credit is rejected", () => {
    const r = guardJournal(manual([
      { accountId: "Rent", debit: 100, credit: 100 },
      { accountId: "HDFC", credit: 0 },
    ]), ctx());
    expect(r.ok).toBe(false);
    expect(rules(r).hard).toContain("H-02");
  });

  it("AT-03 zero journal or zero lines are rejected", () => {
    const r = guardJournal(manual([
      { accountId: "Rent", debit: 0 },
      { accountId: "HDFC", credit: 0 },
    ]), ctx());
    expect(r.ok).toBe(false);
    expect(rules(r).hard).toEqual(expect.arrayContaining(["H-02", "H-03"]));
  });

  it("H-03 balances in paise, so float noise does not pass or fail wrongly", () => {
    const ok = guardJournal(manual([
      { accountId: "Rent", debit: 0.1 },
      { accountId: "Rent", debit: 0.2, dimensions: { department: "ops" } },
      { accountId: "HDFC", credit: 0.3 },
    ]), ctx());
    expect(rules(ok).hard).not.toContain("H-03");
    const off = guardJournal(manual([{ accountId: "Rent", debit: 100.01 }, { accountId: "HDFC", credit: 100 }]), ctx());
    expect(rules(off).hard).toContain("H-03");
  });

  it("AT-04 debit and credit to the same account only is rejected; a department reclass is allowed", () => {
    const r = guardJournal(manual([{ accountId: "Rent", debit: 100 }, { accountId: "Rent", credit: 100 }]), ctx());
    expect(rules(r).hard).toContain("H-10");
    const reclass = guardJournal(manual([
      { accountId: "Rent", debit: 100, dimensions: { department: "sales" } },
      { accountId: "Rent", credit: 100, dimensions: { department: "ops" } },
    ]), ctx());
    expect(reclass.ok).toBe(true);
  });

  it("AT-05 posting to a group account is rejected", () => {
    const r = guardJournal(manual([{ accountId: "HDFC", debit: 100 }, { accountId: "Equity group", credit: 100 }]), ctx());
    expect(rules(r).hard).toContain("H-04");
  });

  it("AT-06 AR or AP line with no party is rejected, even as an adjustment", () => {
    const r = guardJournal(manual([
      { accountId: "AR", debit: 100, isAdjustment: true, adjustmentReason: "write-back" },
      { accountId: "Sales", credit: 100 },
    ]), ctx());
    expect(rules(r).hard).toContain("H-06");
    const ap = guardJournal({ ...manual([{ accountId: "Rent", debit: 100 }, { accountId: "AP", credit: 100 }]), origin: "purchase" }, ctx());
    expect(rules(ap).hard).toEqual(["H-06"]);
  });

  it("H-05 manual line on AR without the adjustment tag is rejected; with tag, reason and customer it passes", () => {
    const untagged = guardJournal(manual([{ accountId: "AR", debit: 100, partyId: "c1" }, { accountId: "Sales", credit: 100 }]), ctx());
    expect(rules(untagged).hard).toContain("H-05");
    const tagged = guardJournal(manual([
      { accountId: "AR", debit: 100, partyId: "c1", partyType: "customer", isAdjustment: true, adjustmentReason: "missed invoice" },
      { accountId: "Sales", credit: 100 },
    ]), ctx());
    expect(tagged.ok).toBe(true);
  });

  it("H-11 retained earnings takes no manual lines", () => {
    const r = guardJournal(manual([{ accountId: "Retained", debit: 100 }, { accountId: "Capital", credit: 100 }]), ctx());
    expect(rules(r).hard).toContain("H-11");
  });

  it("AT-07 cash paid beyond balance is rejected; bank goes to a soft flag unless within overdraft", () => {
    const cash = guardJournal(manual([{ accountId: "Rent", debit: 9_00_000 }, { accountId: "Main Cash", credit: 9_00_000 }]), ctx());
    expect(rules(cash).hard).toContain("H-09");
    const bank = guardJournal(manual([{ accountId: "Rent", debit: 9_00_000 }, { accountId: "HDFC", credit: 9_00_000 }]), ctx());
    expect(bank.ok).toBe(true);
    expect(rules(bank).soft).toContain("S-07");
    const withOd = ctx();
    (withOd.accounts as Map<string, GuardAccount>).set("HDFC", acc("HDFC", "bank", { balanceMinor: 0, overdraftLimitMinor: 10_00_000_00 }));
    expect(rules(guardJournal(manual([{ accountId: "Rent", debit: 9_00_000 }, { accountId: "HDFC", credit: 9_00_000 }]), withOd)).soft).not.toContain("S-07");
  });

  it("AT-08 expense driven to a credit balance is a soft flag", () => {
    const r = guardJournal(manual([{ accountId: "HDFC", debit: 5000 }, { accountId: "Rent", credit: 5000 }], { voucherType: "receipt" }), ctx());
    expect(r.ok).toBe(true);
    expect(rules(r).soft).toContain("S-01");
  });

  it("AT-09 posting to an inactive account is rejected", () => {
    const r = guardJournal(manual([{ accountId: "Old courier", debit: 1900 }, { accountId: "HDFC", credit: 1900 }]), ctx());
    expect(rules(r).hard).toContain("H-04");
  });

  it("AT-10 posting into a locked period is rejected, whatever the origin", () => {
    for (const origin of ["manual", "payroll"] as const) {
      const r = guardJournal(
        { ...manual([{ accountId: "Salary", debit: 100 }, { accountId: "HDFC", credit: 100 }]), date: "2026-03-31", origin },
        ctx({ lockedThrough: new Date("2026-03-31T23:59:59Z") }),
      );
      expect(rules(r).hard).toContain("H-08");
    }
  });

  it("unknown or unclassified accounts are rejected", () => {
    const c = ctx();
    (c.accounts as Map<string, GuardAccount>).set("Legacy", acc("Legacy", null));
    const r = guardJournal(manual([{ accountId: "Legacy", debit: 1 }, { accountId: "Nope", credit: 1 }]), c);
    expect(r.violations.filter((v) => v.rule === "H-04")).toHaveLength(2);
  });

  it("H-12 a posted journal cannot be changed", () => {
    const r = guardJournal(manual([{ accountId: "Rent", debit: 1 }, { accountId: "HDFC", credit: 1 }]), ctx({ existingStatus: "posted" }));
    expect(rules(r).hard).toContain("H-12");
  });

  it("S-04 cash at or above the ₹2 lakh limit is flagged", () => {
    const c = ctx();
    (c.accounts as Map<string, GuardAccount>).set("Main Cash", acc("Main Cash", "cash", { balanceMinor: 0 }));
    const r = guardJournal(manual([{ accountId: "Main Cash", debit: 2_00_000 }, { accountId: "Sales", credit: 2_00_000 }]), c);
    expect(rules(r).soft).toContain("S-04");
  });

  it("a normal bank payment of rent passes with no flags", () => {
    const c = ctx();
    (c.accounts as Map<string, GuardAccount>).set("HDFC", acc("HDFC", "bank", { balanceMinor: 1_00_000_00 }));
    const r = guardJournal(manual([{ accountId: "Rent", debit: 25_000 }, { accountId: "HDFC", credit: 25_000 }], { voucherType: "payment" }), c);
    expect(r).toEqual({ ok: true, violations: [], flags: [], needsReview: false });
  });
});

describe("registry completeness", () => {
  it("defines every class id exactly once", () => {
    expect(Object.keys(ACCOUNT_CLASSES).sort()).toEqual([...ACCOUNT_CLASS_IDS].sort());
  });
});

describe("§67.10 decisions D2-D4", () => {
  const extra = (...a: GuardAccount[]) => {
    const c = ctx();
    for (const x of a) (c.accounts as Map<string, GuardAccount>).set(x.id, x);
    return c;
  };

  it("D2 payroll run lines to salaries payable need no employee; manual ones do", () => {
    const c = extra(acc("Salaries payable", "employee_payable", { balanceMinor: 0 }));
    const lines = [{ accountId: "Salary", debit: 50_000 }, { accountId: "Salaries payable", credit: 50_000 }];
    expect(guardJournal({ ...manual(lines), origin: "payroll", payrollRunId: "PR-2026-11" }, c).ok).toBe(true);
    expect(rules(guardJournal({ ...manual(lines), origin: "payroll" }, c)).hard).toContain("H-06");
    const reimb = manual([{ accountId: "Rent", debit: 500 }, { accountId: "Salaries payable", credit: 500, isAdjustment: true, adjustmentReason: "reimbursement" }]);
    expect(rules(guardJournal(reimb, c)).hard).toContain("H-06");
  });

  it("D3 rounding up to ₹1 passes; more is ROUNDING_OVER_CAP", () => {
    const c = extra(acc("Round off", "other_expense", { roles: ["ROUNDING"] }));
    const ok = guardJournal(manual([{ accountId: "Rent", debit: 99.5 }, { accountId: "Round off", debit: 0.5 }, { accountId: "HDFC", credit: 100 }]), c);
    expect(ok.ok).toBe(true);
    const over = guardJournal(manual([{ accountId: "Rent", debit: 98 }, { accountId: "Round off", debit: 2 }, { accountId: "HDFC", credit: 100 }]), c);
    expect(over.violations.map((v) => v.code)).toContain("ROUNDING_OVER_CAP");
  });

  it("D4 GRNI takes only inventory receipts (credit) and the bill match (debit)", () => {
    const c = extra(acc("GRNI", "accrued_expense", { roles: ["GRNI"] }), acc("Stock", "inventory", { balanceMinor: 0 }), acc("Vendor", "trade_payable"));
    expect(guardJournal({ ...manual([{ accountId: "Stock", debit: 100 }, { accountId: "GRNI", credit: 100 }]), origin: "inventory" }, c).ok).toBe(true);
    expect(guardJournal({ ...manual([{ accountId: "GRNI", debit: 100 }, { accountId: "Vendor", credit: 100, partyId: "v1" }]), origin: "purchase" }, c).ok).toBe(true);
    expect(rules(guardJournal(manual([{ accountId: "GRNI", debit: 100 }, { accountId: "HDFC", credit: 100 }]), c)).hard).toContain("H-05");
  });

  it("D1 a manual dividend line needs the board resolution reference", () => {
    const c = extra(acc("Interim dividend", "dividend", { balanceMinor: 0 }));
    const lines = [{ accountId: "Interim dividend", debit: 1_00_000 }, { accountId: "HDFC", credit: 1_00_000 }];
    expect(rules(guardJournal(manual(lines), c)).hard).toContain("H-05");
    expect(guardJournal(manual([{ ...lines[0], reference: "BR/2026/07" }, lines[1]]), c).ok).toBe(true);
  });
});
