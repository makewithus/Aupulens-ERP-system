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
import { guardJournal, loadGuardFacts, type JournalDraft } from "@/lib/accounting/postingGuard";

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
});
