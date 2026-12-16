/**
 * ACC-04: the guard's fact loader on a real disposable MongoDB (balances from posted lines, parties,
 * period locks, tenant scope, transaction session) and the observe/enforce/off modes.
 * Skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import Customer from "@/models/sales/Customer";
import TransactionLock from "@/models/finance/TransactionLock";
import Payroll from "@/models/hr/Payroll";
import { setRoleAccount } from "@/lib/accounting/accountRoles";
import { guardJournal, loadGuardFacts, type JournalDraft } from "@/lib/accounting/postingGuard";
import { createPostedJournalEntry, PostingRuleError } from "@/lib/accounting/posting";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-acc04";
const OTHER = "tenant-acc04-other";
const USER = new mongoose.Types.ObjectId();

describe.skipIf(!run)("posting guard facts and modes (ACC-04)", () => {
  let cash: string, rent: string, ar: string, foreignRent: string, customer: string, foreignCustomer: string;

  beforeAll(async () => {
    await connectDB();
    cash = String((await Account.create({ tenantId: T, accountName: "Main Cash", accountClass: "cash" }))._id);
    rent = String((await Account.create({ tenantId: T, accountName: "Rent", accountClass: "other_expense" }))._id);
    ar = String((await Account.create({ tenantId: T, accountName: "Receivables", accountClass: "trade_receivable" }))._id);
    foreignRent = String((await Account.create({ tenantId: OTHER, accountName: "Rent", accountClass: "other_expense" }))._id);
    const party = (tenantId: string) => Customer.create({ tenantId, header: { name: `P ${tenantId}`, displayName: "P", is_company: true }, createdBy: USER });
    customer = String((await party(T))._id);
    foreignCustomer = String((await party(OTHER))._id);
    // ₹1,000 of posted cash, plus a draft that must not count
    const line = (accountId: string, debit: number, credit: number) => ({ accountId: new mongoose.Types.ObjectId(accountId), debit, credit });
    await JournalEntry.collection.insertMany([
      { tenantId: T, status: "posted", header: { name: "JV-1", date: new Date(), journalType: "general" }, lineIds: [line(cash, 1000, 0), line(ar, 0, 1000)] },
      { tenantId: T, status: "draft", header: { name: "JV-2", date: new Date(), journalType: "general" }, lineIds: [line(cash, 5000, 0), line(ar, 0, 5000)] },
    ]);
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  const draft = (lines: JournalDraft["lines"], extra: Partial<JournalDraft> = {}): JournalDraft => ({
    date: new Date("2026-12-01"), origin: "manual", createdBy: String(USER), lines, ...extra,
  });

  it("loads balances from posted lines only, parties and accounts of this tenant only", async () => {
    const f = await loadGuardFacts(draft([
      { accountId: cash, debitMinor: 0, creditMinor: 100 },
      { accountId: foreignRent, debitMinor: 100, creditMinor: 0 },
      { accountId: ar, debitMinor: 0, creditMinor: 0, partyId: customer },
      { accountId: ar, debitMinor: 0, creditMinor: 0, partyId: foreignCustomer },
    ]), { tenantId: T });
    expect(f.accounts.get(cash)).toMatchObject({ name: "Main Cash", accountClass: "cash", balanceMinor: 100_000, active: true });
    expect(f.accounts.has(foreignRent)).toBe(false);
    expect([...(f.parties.get(customer) ?? [])]).toEqual(["customer", "vendor"]);
    expect(f.parties.has(foreignCustomer)).toBe(false);
    expect(f.periodLockMessage).toBeNull();
  });

  it("cash beyond its posted balance is rejected; within it, clear (H-09 against real balances)", async () => {
    const over = await guardJournal(draft([{ accountId: rent, debitMinor: 100_001, creditMinor: 0 }, { accountId: cash, debitMinor: 0, creditMinor: 100_001 }]), { tenantId: T, mode: "enforce" });
    expect(over).toMatchObject({ status: "rejected", blocking: true });
    expect(over.violations.map((v) => v.rule)).toEqual(["H-09"]);
    const within = await guardJournal(draft([{ accountId: rent, debitMinor: 100_000, creditMinor: 0 }, { accountId: cash, debitMinor: 0, creditMinor: 100_000 }]), { tenantId: T, mode: "enforce" });
    expect(within).toMatchObject({ status: "clear", blocking: false });
  });

  it("a locked period is reported as H-08", async () => {
    await TransactionLock.create({ tenantId: T, module: "all", isLocked: true, lockedUpToDate: new Date("2026-11-30"), lockedBy: USER, createdBy: USER });
    const r = await guardJournal(draft([{ accountId: rent, debitMinor: 100, creditMinor: 0 }, { accountId: cash, debitMinor: 0, creditMinor: 100 }], { date: new Date("2026-11-15"), origin: "payroll" }), { tenantId: T });
    expect(r.violations.map((v) => v.rule)).toContain("H-08");
    await TransactionLock.deleteMany({ tenantId: T });
  });

  it("observe never blocks but logs; off skips; reads work inside a transaction session", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bad = draft([{ accountId: foreignRent, debitMinor: 100, creditMinor: 0 }, { accountId: cash, debitMinor: 0, creditMinor: 100 }]);
    const observed = await guardJournal(bad, { tenantId: T, mode: "observe" });
    expect(observed).toMatchObject({ status: "rejected", blocking: false, mode: "observe" });
    expect(warn).toHaveBeenCalledWith("[posting-guard]", expect.stringContaining("H-04@1"));
    warn.mockRestore();
    expect(await guardJournal(bad, { tenantId: T, mode: "off" })).toMatchObject({ status: "clear", blocking: false });

    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        const r = await guardJournal(draft([{ accountId: rent, debitMinor: 100, creditMinor: 0 }, { accountId: cash, debitMinor: 0, creditMinor: 100 }]), { tenantId: T, session, mode: "enforce" });
        expect(r.status).toBe("clear");
      });
    } finally {
      await session.endSession();
    }
  });

  it("§67.10: loads the rounding and GRNI role accounts and checks the payroll run in this tenant", async () => {
    const T2 = "tenant-acc04-step3";
    const round = await Account.create({ tenantId: T2, code: "619940", name: "Rounding off", accountClass: "other_expense" });
    const grni = await Account.create({ tenantId: T2, code: "212320", name: "Goods received not invoiced", accountClass: "accrued_expense" });
    await setRoleAccount(T2, "rounding", round._id);
    await setRoleAccount(T2, "grni", grni._id);
    const period = { month: 11, year: 2026, startDate: new Date("2026-11-01"), endDate: new Date("2026-11-30") };
    const item = (grossSalary: number, netSalary: number) => ({ employeeId: new mongoose.Types.ObjectId(), employeeCode: "E", employeeName: "E", grossSalary, netSalary });
    const tied = await Payroll.create({ tenantId: T2, payrollCode: "PAY-A", payrollPeriod: period, lineItems: [item(30000.5, 27000.25), item(19999.5, 17999.75)], totals: { totalGross: 50000, totalNet: 45000 } });
    const off = await Payroll.create({ tenantId: T2, payrollCode: "PAY-B", payrollPeriod: period, lineItems: [item(30000, 27000)], totals: { totalGross: 50000, totalNet: 45000 } });
    const foreign = await Payroll.create({ tenantId: OTHER, payrollCode: "PAY-C", payrollPeriod: period, lineItems: [item(100, 90)], totals: { totalGross: 100, totalNet: 90 } });

    const lines = [{ accountId: String(round._id), debitMinor: 100, creditMinor: 0 }];
    const facts = (payrollRunId?: string) => loadGuardFacts(draft(lines, { origin: "payroll", payrollRunId }), { tenantId: T2 });
    expect(await facts(String(tied._id))).toMatchObject({ roundingAccountId: String(round._id), grniAccountId: String(grni._id), payrollRun: { tiesOut: true } });
    expect((await facts(String(off._id))).payrollRun).toEqual({ tiesOut: false });
    expect((await facts(String(foreign._id))).payrollRun).toBeNull();
    expect((await facts()).payrollRun).toBeUndefined();
    // the original tenant has no roles: nothing to watch
    expect(await loadGuardFacts(draft(lines), { tenantId: T })).toMatchObject({ roundingAccountId: null, grniAccountId: null });

    const overCap = await guardJournal(draft([
      { accountId: String(round._id), debitMinor: 150, creditMinor: 0 },
      { accountId: String(grni._id), debitMinor: 0, creditMinor: 150 },
    ], { origin: "manual" }), { tenantId: T2, mode: "enforce" });
    expect(overCap.blocking).toBe(true);
    expect(overCap.violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: "H-03", code: "ROUNDING_OVER_CAP" }),
      expect.objectContaining({ rule: "H-05", accountId: String(grni._id) }),
    ]));
  });

  it("isolates watched role errors: a broken rounding role does not clear grniAccountId", async () => {
    const T3 = "tenant-acc04-role-isolation";
    const tempRound = await Account.create({ tenantId: T3, code: "619940", name: "Rounding off", accountClass: "other_expense" });
    const grni = await Account.create({ tenantId: T3, code: "212320", name: "Goods received not invoiced", accountClass: "accrued_expense" });
    await setRoleAccount(T3, "rounding", tempRound._id);
    await setRoleAccount(T3, "grni", grni._id);
    await Account.deleteOne({ _id: tempRound._id }); // manual rounding role now triggers ROLE_ACCOUNT_INVALID

    const loaded = await loadGuardFacts(draft([{ accountId: String(grni._id), debitMinor: 100, creditMinor: 0 }], { origin: "manual" }), { tenantId: T3 });
    expect(loaded.roundingAccountId).toBeNull();
    expect(loaded.grniAccountId).toBe(String(grni._id));

    const blocked = await guardJournal(draft([
      { accountId: String(grni._id), debitMinor: 100, creditMinor: 0 },
      { accountId: String(grni._id), debitMinor: 0, creditMinor: 100 },
    ], { origin: "manual" }), { tenantId: T3, mode: "enforce" });
    expect(blocked.violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: "H-05", accountId: String(grni._id) }),
    ]));
  });

  it("blocks agent-initiated journal entries even when default/env guard mode is observe", async () => {
    const T4 = "tenant-acc04-agent-block";
    const cashA = await Account.create({ tenantId: T4, code: "110110", name: "Petty Cash", accountClass: "cash" });
    const rentA = await Account.create({ tenantId: T4, code: "610310", name: "Rent", accountClass: "other_expense" });
    const prevMode = process.env.POSTING_GUARD_MODE;
    process.env.POSTING_GUARD_MODE = "observe";
    try {
      await expect(
        createPostedJournalEntry({
          tenantId: T4,
          origin: "expenses",
          voucherType: "journal",
          header: { date: new Date("2026-12-01"), journalType: "general", ref: "agent-overdraw" },
          lineIds: [
            { accountId: rentA._id, debit: 5000, credit: 0 },
            { accountId: cashA._id, debit: 0, credit: 5000 },
          ],
          createdBy: USER,
          actors: { requestedBy: { kind: "agent", id: "expense-agent" }, postedBy: { kind: "agent", id: "expense-agent" } },
        }, null, { emitEvent: false }),
      ).rejects.toBeInstanceOf(PostingRuleError);
      expect(await JournalEntry.countDocuments({ tenantId: T4 })).toBe(0);
    } finally {
      if (prevMode === undefined) delete process.env.POSTING_GUARD_MODE;
      else process.env.POSTING_GUARD_MODE = prevMode;
    }
  });
});
