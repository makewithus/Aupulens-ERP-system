import { describe, expect, it } from "vitest";
import {
  DEFAULT_CASH_LIMIT_MINOR,
  acknowledgeFlag,
  evaluateJournal,
  postingGuardMode,
  postingRuleError,
  toMinor,
  type GuardAccount,
  type GuardFacts,
  type JournalDraft,
} from "@/lib/accounting/postingGuard";
import type { AccountClassId } from "@/lib/accounting/classes/registry";

// ACC-04: posting guard rules, PRD §66.3, acceptance tests AT-01..AT-10 (§66.7), no database.

const acct = (id: string, accountClass: AccountClassId, extra: Partial<GuardAccount> = {}): GuardAccount => ({
  id, name: id, accountClass, active: true, isPosting: accountClass !== "group", overdraftLimitMinor: 0, balanceMinor: 0, ...extra,
});

const facts = (accounts: GuardAccount[], extra: Partial<GuardFacts> = {}): GuardFacts => ({
  accounts: new Map(accounts.map((a) => [a.id, a])),
  parties: new Map([["cust1", new Set(["customer", "vendor"] as const)], ["vend1", new Set(["vendor"] as const)]]),
  periodLockMessage: null,
  requiredDimensions: [],
  cashLimitMinor: DEFAULT_CASH_LIMIT_MINOR,
  ...extra,
});

const journal = (lines: JournalDraft["lines"], extra: Partial<JournalDraft> = {}): JournalDraft => ({
  date: new Date("2026-12-01"), origin: "manual", createdBy: "u1", lines, ...extra,
});
const dr = (accountId: string, amount: number, extra = {}) => ({ accountId, debitMinor: amount, creditMinor: 0, ...extra });
const cr = (accountId: string, amount: number, extra = {}) => ({ accountId, debitMinor: 0, creditMinor: amount, ...extra });
const rules = (r: { violations: { rule: string }[]; flags: { rule: string }[] }) => [...r.violations, ...r.flags].map((v) => v.rule);

const BANK_FUNDED = acct("bank", "bank", { balanceMinor: toMinor(10_00_000) });
const CASH_FUNDED = acct("cash", "cash", { balanceMinor: toMinor(5_00_000) });

describe("posting guard acceptance tests (AT-01..AT-10)", () => {
  it("AT-01: Dr Capital / Cr Salary is flagged S-02 and clears only with a second user's reason", () => {
    const f = facts([acct("capital", "share_capital", { balanceMinor: -toMinor(5_00_000) }), acct("salary", "employee_cost", { balanceMinor: toMinor(50_000) })]);
    const draft = journal([dr("capital", 10_000), cr("salary", 10_000)]);
    const first = evaluateJournal(draft, f);
    expect(first.status).toBe("needs_review");
    expect(first.violations).toEqual([]);
    const s02 = first.flags.find((x) => x.rule === "S-02")!;
    expect(s02).toBeDefined();

    expect(() => acknowledgeFlag(s02, { actorId: "u1", creatorId: "u1", reason: "owner correction" })).toThrow(/creator/);
    expect(() => acknowledgeFlag(s02, { actorId: "u2", creatorId: "u1", reason: "  " })).toThrow(/reason/);
    // a self-acknowledgement smuggled into the draft is ignored
    expect(evaluateJournal({ ...draft, acknowledgements: [{ rule: "S-02", line: s02.line, clearedBy: "u1", reason: "x", clearedAt: new Date() }] }, f).status).toBe("needs_review");

    const ack = acknowledgeFlag(s02, { actorId: "u2", creatorId: "u1", reason: "Capital withdrawn to fund salaries, approved by owner" });
    const cleared = evaluateJournal({ ...draft, acknowledgements: [ack] }, f);
    expect(cleared.status).toBe("clear");
    expect(cleared.acknowledged).toEqual([ack]);
  });

  it("AT-02: a line with both a debit and a credit is rejected (H-02)", () => {
    const r = evaluateJournal(journal([{ accountId: "bank", debitMinor: 100, creditMinor: 100 }, dr("rent", 100), cr("bank", 100)]), facts([BANK_FUNDED, acct("rent", "other_expense")]));
    expect(r.status).toBe("rejected");
    expect(r.violations).toContainEqual(expect.objectContaining({ rule: "H-02", line: 1 }));
  });

  it("AT-03: a zero-total journal, or a line of 0 on both sides, is rejected (H-02)", () => {
    const f = facts([BANK_FUNDED, acct("rent", "other_expense")]);
    expect(evaluateJournal(journal([dr("rent", 0), cr("bank", 0)]), f).violations.map((v) => v.rule)).toEqual(["H-02", "H-02"]);
    expect(evaluateJournal(journal([dr("rent", 500), cr("bank", 500), dr("rent", 0)]), f).status).toBe("rejected");
  });

  it("AT-04: debit and credit to the same account only is rejected (H-10); a dimension reclass passes", () => {
    const f = facts([acct("rent", "other_expense", { balanceMinor: 1_000 })]);
    expect(rules(evaluateJournal(journal([dr("rent", 500), cr("rent", 500)]), f))).toContain("H-10");
    const reclass = evaluateJournal(journal([dr("rent", 500, { dimensions: { department: "Sales" } }), cr("rent", 500, { dimensions: { department: "Ops" } })]), f);
    expect(rules(reclass)).not.toContain("H-10");
  });

  it("AT-05: posting to a group (header) account is rejected (H-04, isPosting false)", () => {
    const r = evaluateJournal(journal([dr("equity-group", 100), cr("bank", 100)]), facts([BANK_FUNDED, acct("equity-group", "group")]));
    expect(r.violations).toContainEqual(expect.objectContaining({ rule: "H-04", line: 1 }));
  });

  it("AT-06: an AR or AP control line with no party is rejected (H-06)", () => {
    const f = facts([BANK_FUNDED, acct("ar", "trade_receivable"), acct("ap", "trade_payable"), acct("sales", "revenue")]);
    const ar = evaluateJournal(journal([dr("ar", 1_000), cr("sales", 1_000)], { origin: "sales" }), f);
    expect(ar.violations).toContainEqual(expect.objectContaining({ rule: "H-06", line: 1, message: expect.stringMatching(/needs a customer/) }));
    const ap = evaluateJournal(journal([dr("ap", 1_000, { partyId: "stranger" }), cr("bank", 1_000)], { origin: "banking" }), f);
    expect(ap.violations).toContainEqual(expect.objectContaining({ rule: "H-06", line: 1 }));
    // with the right party both pass H-06
    expect(rules(evaluateJournal(journal([dr("ar", 1_000, { partyId: "cust1" }), cr("sales", 1_000)], { origin: "sales" }), f))).not.toContain("H-06");
    expect(rules(evaluateJournal(journal([dr("ap", 1_000, { partyId: "vend1" }), cr("bank", 1_000)], { origin: "banking" }), f))).not.toContain("H-06");
  });

  it("AT-07: paying out cash beyond its balance is rejected; bank is a soft flag unless the overdraft limit covers it", () => {
    const expense = acct("rent", "other_expense");
    const cash = evaluateJournal(journal([dr("rent", toMinor(9_00_000)), cr("cash", toMinor(9_00_000))]), facts([expense, acct("cash", "cash")]));
    expect(cash.violations).toContainEqual(expect.objectContaining({ rule: "H-09", line: 2 }));

    const bankDraft = journal([dr("rent", toMinor(9_00_000)), cr("bank", toMinor(9_00_000))]);
    const bank = evaluateJournal(bankDraft, facts([expense, acct("bank", "bank")]));
    expect(bank.status).toBe("needs_review");
    expect(bank.flags).toContainEqual(expect.objectContaining({ rule: "S-07" }));
    const covered = evaluateJournal(bankDraft, facts([expense, acct("bank", "bank", { overdraftLimitMinor: toMinor(10_00_000) })]));
    expect(rules(covered)).not.toContain("S-07");
  });

  it("AT-08: driving an expense to a credit balance is a soft flag (S-01)", () => {
    const r = evaluateJournal(journal([dr("bank", 5_000), cr("rent", 5_000)]), facts([BANK_FUNDED, acct("rent", "other_expense", { balanceMinor: 1_000 })]));
    expect(r.status).toBe("needs_review");
    expect(r.flags).toContainEqual(expect.objectContaining({ rule: "S-01", accountId: "rent" }));
    // a partial refund that leaves a debit balance is fine
    expect(evaluateJournal(journal([dr("bank", 500), cr("rent", 500)]), facts([BANK_FUNDED, acct("rent", "other_expense", { balanceMinor: 1_000 })])).status).toBe("clear");
  });

  it("AT-09: posting to an inactive account is rejected (H-04)", () => {
    const r = evaluateJournal(journal([dr("rent", 100), cr("bank", 100)]), facts([BANK_FUNDED, acct("rent", "other_expense", { active: false })]));
    expect(r.violations).toContainEqual(expect.objectContaining({ rule: "H-04", line: 1, message: expect.stringMatching(/inactive/) }));
  });

  it("AT-10: posting into a locked period is rejected for every origin (H-08)", () => {
    const f = facts([BANK_FUNDED, acct("rent", "other_expense"), acct("salary", "employee_cost")], { periodLockMessage: "All transactions are locked up to 30/11/2026." });
    for (const origin of ["manual", "payroll", "expenses"] as const) {
      const r = evaluateJournal(journal([dr("salary", 100), cr("bank", 100)], { origin }), f);
      expect(r.violations).toContainEqual(expect.objectContaining({ rule: "H-08" }));
    }
  });
});

describe("other posting guard rules", () => {
  it("H-01 one line, H-03 unbalanced, H-04 unknown account", () => {
    const f = facts([BANK_FUNDED, acct("rent", "other_expense")]);
    expect(rules(evaluateJournal(journal([dr("rent", 100)]), f))).toEqual(expect.arrayContaining(["H-01", "H-03"]));
    expect(rules(evaluateJournal(journal([dr("rent", 100), cr("bank", 90)]), f))).toContain("H-03");
    expect(rules(evaluateJournal(journal([dr("ghost", 100), cr("bank", 100)]), f))).toContain("H-04");
  });

  it("H-02 rejects fractions of a paisa", () => {
    expect(rules(evaluateJournal(journal([dr("rent", 100.5), cr("bank", 100.5)]), facts([BANK_FUNDED, acct("rent", "other_expense")])))).toContain("H-02");
  });

  it("H-05: origins outside the class's list are refused; adjustment-only accounts need flag, reason and party", () => {
    const f = facts([BANK_FUNDED, acct("ar", "trade_receivable"), acct("income", "revenue"), acct("stock", "inventory")]);
    expect(rules(evaluateJournal(journal([dr("stock", 100), cr("bank", 100)]), f))).toContain("H-05"); // inventory takes no manual lines
    const manualAr = journal([dr("ar", 100, { partyId: "cust1" }), cr("income", 100)]);
    expect(evaluateJournal(manualAr, f).violations).toContainEqual(expect.objectContaining({ rule: "H-05", fix: expect.stringMatching(/adjustment.*reason/) }));
    expect(rules(evaluateJournal({ ...manualAr, isAdjustment: true, reason: "write-off" }, f))).not.toContain("H-05");
  });

  it("H-07 required dimensions, H-11 owned accounts, H-12 posted journals", () => {
    const f = facts([BANK_FUNDED, acct("rent", "other_expense"), acct("re", "retained_earnings")], { requiredDimensions: ["department"] });
    expect(rules(evaluateJournal(journal([dr("rent", 100), cr("bank", 100)]), f))).toContain("H-07");
    const g = facts([BANK_FUNDED, acct("re", "retained_earnings")]);
    expect(rules(evaluateJournal(journal([dr("re", 100), cr("bank", 100)]), g))).toContain("H-11");
    expect(rules(evaluateJournal(journal([dr("re", 100), cr("bank", 100)], { origin: "year_end_close" }), g))).not.toContain("H-11");
    expect(rules(evaluateJournal(journal([dr("bank", 100), cr("re", 100)], { existingStatus: "posted", origin: "year_end_close" }), g))).toContain("H-12");
  });

  it("S-03 income against expense, S-04 cash limit, S-05 voucher type, S-06 anomaly", () => {
    const f = facts([CASH_FUNDED, BANK_FUNDED, acct("sales", "revenue", { balanceMinor: -toMinor(1_00_000) }), acct("salary", "employee_cost", { balanceMinor: toMinor(1_00_000) }), acct("rent", "other_expense")]);
    expect(rules(evaluateJournal(journal([dr("sales", 100), cr("salary", 100)]), f))).toContain("S-03");
    expect(rules(evaluateJournal(journal([dr("rent", toMinor(2_00_000)), cr("cash", toMinor(2_00_000))]), f))).toContain("S-04");
    expect(rules(evaluateJournal(journal([dr("rent", toMinor(1_99_999)), cr("cash", toMinor(1_99_999))]), f))).not.toContain("S-04");
    expect(rules(evaluateJournal(journal([dr("rent", 100), cr("cash", 100)], { voucherType: "contra" }), f))).toContain("S-05");
    expect(rules(evaluateJournal(journal([dr("cash", 100), cr("bank", 100)], { voucherType: "contra" }), f))).not.toContain("S-05");
    expect(rules(evaluateJournal(journal([dr("rent", 100), cr("bank", 100)]), { ...f, anomalyScore: 0.95 }))).toContain("S-06");
  });

  it("an ordinary expense paid from a funded bank is clear", () => {
    expect(evaluateJournal(journal([dr("rent", 25_000), cr("bank", 25_000)]), facts([BANK_FUNDED, acct("rent", "other_expense")])).status).toBe("clear");
  });

  it("blocks posting to an unclassified account with H-04", () => {
    const legacy: GuardAccount = { id: "old", name: "Old", active: true, isPosting: true, overdraftLimitMinor: 0, balanceMinor: 0 };
    const r = evaluateJournal(journal([dr("old", 100), cr("bank", 100)]), facts([BANK_FUNDED, legacy]));
    expect(r.status).toBe("rejected");
    expect(r.violations).toContainEqual(expect.objectContaining({ rule: "H-04", line: 1, accountId: "old", message: expect.stringMatching(/no account class/) }));
  });

  it("mode defaults to observe; the error contract carries the hard violations", () => {
    expect(postingGuardMode(undefined)).toBe("observe");
    expect(postingGuardMode("bogus")).toBe("observe");
    expect(postingGuardMode("enforce")).toBe("enforce");
    expect(postingGuardMode("off")).toBe("off");
    const r = evaluateJournal(journal([dr("rent", 100)]), facts([acct("rent", "other_expense")]));
    expect(postingRuleError(r)).toEqual({ error: "POSTING_RULE_FAILED", violations: r.violations });
    expect(r.violations[0]).toEqual(expect.objectContaining({ rule: expect.any(String), message: expect.any(String), fix: expect.any(String) }));
  });
});

describe("§67.10 client decisions in the guard (Step 3)", () => {
  const ROUND = acct("round", "other_expense");
  const SALES = acct("sales", "revenue");
  const AR = acct("ar", "trade_receivable");

  it("D3: rounding up to ₹1 per document passes; above the cap is H-03 ROUNDING_OVER_CAP", () => {
    const f = facts([ROUND, SALES, AR], { roundingAccountId: "round" });
    const invoice = (roundMinor: number) =>
      journal([dr("ar", 1_000_00, { partyId: "cust1" }), cr("sales", 1_000_00 - roundMinor), cr("round", roundMinor)], { origin: "sales" });
    expect(evaluateJournal(invoice(100), f)).toMatchObject({ status: "clear", violations: [] });
    const over = evaluateJournal(invoice(101), f);
    expect(over.violations).toEqual([expect.objectContaining({ rule: "H-03", code: "ROUNDING_OVER_CAP", line: 3, accountId: "round" })]);
    // without a rounding role (legacy workspace) the cap has no account to watch
    expect(rules(evaluateJournal(invoice(101), facts([acct("round", "other_expense"), SALES, AR])))).not.toContain("H-03");
  });

  it("D3: crediting Rounding off is not S-01, and invoices (sales) may post to it", () => {
    const f = facts([ROUND, SALES, AR], { roundingAccountId: "round" });
    const r = evaluateJournal(journal([dr("ar", 1_000_00, { partyId: "cust1" }), cr("sales", 999_50), cr("round", 50)], { origin: "sales" }), f);
    expect(rules(r)).toEqual([]);
    // an ordinary other_expense account keeps S-01 on sales (dd256c18 added "sales" for realised FX loss)
    const plain = evaluateJournal(journal([dr("ar", 1_000_00, { partyId: "cust1" }), cr("sales", 999_50), cr("rent", 50)], { origin: "sales" }), facts([acct("rent", "other_expense"), SALES, AR]));
    expect(rules(plain)).toContain("S-01");
    // and still raises H-05 + S-01 for an origin outside other_expense.postedBy
    const disallowed = evaluateJournal(journal([dr("ar", 1_000_00, { partyId: "cust1" }), cr("sales", 999_50), cr("rent", 50)], { origin: "depreciation" }), facts([acct("rent", "other_expense"), SALES, AR]));
    expect(rules(disallowed)).toEqual(expect.arrayContaining(["H-05", "S-01"]));
  });

  it("D4: GRNI takes only inventory and purchase postings, either side; manual and period close are refused", () => {
    const f = facts([acct("grni", "accrued_expense"), acct("stock", "inventory"), acct("accrued", "accrued_expense"), acct("ap", "trade_payable")], { grniAccountId: "grni" });
    const onGrni = (r: ReturnType<typeof evaluateJournal>) => r.violations.filter((v) => v.accountId === "grni");
    const receipt = journal([dr("stock", 30_000_00), cr("grni", 30_000_00)], { origin: "inventory" });
    expect(onGrni(evaluateJournal(receipt, f))).toEqual([]);
    const bill = journal([dr("grni", 30_000_00), cr("ap", 30_000_00, { partyId: "vend1" })], { origin: "purchase" });
    expect(onGrni(evaluateJournal(bill, f))).toEqual([]);
    // a receipt reversal (debit GRNI from inventory) is not blocked: the side is not checked yet
    expect(onGrni(evaluateJournal(journal([dr("grni", 100), cr("stock", 100)], { origin: "inventory" }), f))).toEqual([]);
    for (const origin of ["manual", "period_close"] as const) {
      const r = evaluateJournal({ ...receipt, origin }, f);
      expect(r.violations.find((v) => v.accountId === "grni")).toMatchObject({ rule: "H-05", line: 2 });
    }
    // other accrued_expense accounts keep the class's origins (period close yes, inventory no)
    expect(evaluateJournal(journal([dr("stock", 100), cr("accrued", 100)], { origin: "period_close" }), f).violations.map((v) => v.accountId)).not.toContain("accrued");
    expect(evaluateJournal(journal([dr("stock", 100), cr("accrued", 100)], { origin: "inventory" }), f).violations.map((v) => v.accountId)).toContain("accrued");
  });

  it("D2: a payroll journal with a run that ties out needs no employee on Salaries payable", () => {
    const accounts = [acct("salary", "employee_cost"), acct("payable", "employee_payable")];
    const run = journal([dr("salary", 50_000_00), cr("payable", 50_000_00)], { origin: "payroll", payrollRunId: "run1" });
    expect(rules(evaluateJournal(run, facts(accounts, { payrollRun: { tiesOut: true } })))).not.toContain("H-06");
    expect(evaluateJournal(run, facts(accounts, { payrollRun: { tiesOut: false } })).violations[0]).toMatchObject({ rule: "H-06", message: expect.stringMatching(/do not add up/) });
    expect(evaluateJournal(run, facts(accounts, { payrollRun: null })).violations[0]).toMatchObject({ rule: "H-06", message: expect.stringMatching(/not in this workspace/) });
    // without a run, or from another origin, the employee is still required
    expect(rules(evaluateJournal({ ...run, payrollRunId: null }, facts(accounts)))).toContain("H-06");
    expect(rules(evaluateJournal({ ...run, origin: "manual" }, facts(accounts, { payrollRun: { tiesOut: true } })))).toContain("H-06");
  });
});
