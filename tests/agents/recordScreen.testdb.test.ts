/**
 * SCR-02 / EXP-AT-018 (PRD §61.13): the party and the paying account come from the sentence, every line says why its
 * account was picked, and the checks (period, duplicate, party, TDS, GST, balance, posting rules) show in the preview
 * with nothing written. Deterministic: no model is called.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/auth", () => ({ auth: vi.fn() }));
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import Counter from "@/models/shared/Counter";
import JournalEntry from "@/models/finance/JournalEntry";
import Organization from "@/models/admin/Organization";
import Vendor from "@/models/admin/Vendor";
import AiActionProposal from "@/models/ai/AiActionProposal";
import TransactionLock from "@/models/finance/TransactionLock";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { POST } from "@/app/api/assist/record/route";

const T = "t-scr02-record";
const USER = { id: new mongoose.Types.ObjectId().toString(), tenantId: T, role: "finance", name: "Arjun", email: "arjun@example.test" };
const SENTENCE = "Paid office rent ₹25,000 for December to Sharma Traders from bank";

async function record(text: string, extra: Record<string, unknown> = {}) {
  const res = await POST(new NextRequest("http://localhost:3000/api/assist/record", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, date: "2026-12-05", ...extra }) }));
  return { status: res.status, body: await res.json() };
}
const check = (body: any, id: string) => body.checks.find((c: any) => c.id === id);

describe.skipIf(process.env.QA_RUN_DB_TESTS !== "1")("SCR-02 Record (DB)", () => {
  let bank: any, rent: any, cash: any;

  beforeAll(async () => {
    await connectDB();
    await Promise.all([Account.init(), JournalEntry.init(), Counter.init()]);
  }, 60_000);

  beforeEach(async () => {
    vi.mocked(auth).mockResolvedValue({ user: USER } as any);
    const q = { tenantId: T };
    await Promise.all([Account, AccountRole, Counter, JournalEntry, Vendor, AiActionProposal, TransactionLock].map((m: any) => m.deleteMany(q)));
    await Organization.deleteMany({ subdomain: T });
    await Organization.create({ name: "Record Co", subdomain: T, ownerUserId: USER.id, isActive: true, settings: { ledger: { v2: { reports: true } } } });
    await applyStartingChart({ tenantId: T, createdBy: USER.id, rows: inStartingChart(["ind-as"]) });
    rent = await Account.create({ tenantId: T, code: "619810", name: "Office Rent", accountClass: "other_expense" });
    await Vendor.create({ tenantId: T, name: "Sharma Traders", category: "facilities" });
    bank = await Account.findOne({ tenantId: T, accountClass: "bank" }).lean();
    cash = await Account.findOne({ tenantId: T, accountClass: "cash" }).lean();
    const capital: any = await Account.findOne({ tenantId: T, accountClass: "share_capital" }).lean();
    await createPostedJournalEntry({
      tenantId: T, voucherType: "journal", origin: "opening_balance", createdBy: USER.id,
      header: { journalType: "opening", date: new Date("2026-04-01T06:00:00Z"), ref: "Seed" },
      lineIds: [
        { accountId: bank._id, debit: 500_000, credit: 0, label: "Opening" },
        { accountId: cash._id, debit: 500_000, credit: 0, label: "Opening" },
        { accountId: capital._id, debit: 0, credit: 1_000_000, label: "Opening" },
      ],
    }, null, { emitEvent: false });
  });

  afterAll(async () => { await mongoose.connection.dropDatabase(); });

  const payRent = (ref: string, date: string) => createPostedJournalEntry({
    tenantId: T, voucherType: "journal", origin: "manual", createdBy: USER.id,
    header: { journalType: "general", date: new Date(`${date}T06:00:00Z`), ref },
    lineIds: [{ accountId: rent._id, debit: 25_000, credit: 0, label: ref }, { accountId: bank._id, debit: 0, credit: 25_000, label: ref }],
  }, null, { emitEvent: false });

  it("EXP-AT-018: the party is Sharma Traders and the bank pays, with a reason per line and all checks, and nothing is written", async () => {
    const before = await JournalEntry.countDocuments({ tenantId: T });
    const { status, body } = await record(SENTENCE);
    expect(status).toBe(200);
    expect(body).toMatchObject({ counterparty: "Sharma Traders", knownPayee: true, balanced: true, date: "2026-12-05", duplicate: null });
    expect(body.lines[0]).toMatchObject({ accountName: "Office Rent", debitMinor: 2_500_000, partyName: "Sharma Traders" });
    expect(body.lines[1]).toMatchObject({ accountCode: bank.code, creditMinor: 2_500_000 });
    expect(body.lines[1].why).toContain('You said "from bank"');
    expect(body.lines.every((l: any) => l.why)).toBe(true);
    expect(check(body, "period")).toMatchObject({ status: "pass" });
    expect(check(body, "duplicate")).toMatchObject({ status: "pass" });
    expect(check(body, "tds").detail).toMatch(/not due/i);
    expect(check(body, "balance").value).toBe("₹4,75,000");
    expect(check(body, "rules")).toMatchObject({ status: "pass" });
    // EXP-AT-019: nothing the screen prints carries a ticket, agent or rule code.
    expect(JSON.stringify([body.checks, body.approvalReasons, body.lines])).not.toMatch(/\b(?:[A-Z]{1,4}\d*|EXP-AT)-\d+\b|D42h|expense-agent/);
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(before);
    expect(await AiActionProposal.countDocuments({ tenantId: T })).toBe(0);
  });

  it("a posted look-alike is a duplicate warning naming the entry, and the reason counts past coding; a reversed one is not", async () => {
    const posted = await payRent("Office rent Sharma Traders", "2026-12-03");
    const { body } = await record(SENTENCE);
    expect(body.duplicate).toMatchObject({ journalId: String(posted._id), date: "2026-12-03", amountMinor: 2_500_000 });
    expect(check(body, "duplicate")).toMatchObject({ status: "warn", value: "Possible" });
    expect(body.lines[0].why).toMatch(/same payee booked here 1 of 1 times/);

    await JournalEntry.collection.updateOne({ _id: posted._id }, { $set: { isReversed: true } });
    expect((await record(SENTENCE)).body.duplicate).toBeNull();
  });

  it("a locked period fails its check in the preview", async () => {
    await TransactionLock.create({ tenantId: T, module: "all", lockedUpToDate: new Date("2026-12-31T00:00:00Z"), isLocked: true, reason: "Closed" });
    const { status, body } = await record(SENTENCE);
    expect(status).toBe(200);
    expect(check(body, "period")).toMatchObject({ status: "fail", value: "Locked" });
  });

  it("two banks and no default is a question, never a guess; the answer, a named bank and cash each decide", async () => {
    const hdfc = await Account.create({ tenantId: T, code: "119810", name: "HDFC Current Account", accountClass: "bank" });
    const asked = await record(SENTENCE);
    expect(asked).toMatchObject({ status: 422, body: { code: "PAYING_ACCOUNT_REQUIRED", details: { slot: "payingAccountId" } } });
    expect(asked.body.details.options.map((o: any) => o.id)).toEqual(expect.arrayContaining([String(hdfc._id), String(bank._id)]));

    expect((await record(SENTENCE, { payingAccountId: String(hdfc._id) })).body.lines[1].accountCode).toBe("119810");
    expect((await record(SENTENCE, { payingAccountId: String(rent._id) })).body.code).toBe("INVALID_PAYING_ACCOUNT");
    const named = (await record("Paid office rent ₹25,000 to Sharma Traders from HDFC")).body;
    expect(named).toMatchObject({ counterparty: "Sharma Traders" });
    expect(named.lines[1]).toMatchObject({ accountCode: "119810", why: 'You said "from HDFC"' });
    expect((await record("Paid office rent ₹25,000 to Sharma Traders from ICICI")).body.code).toBe("PAYING_ACCOUNT_REQUIRED");
    expect((await record("Paid office rent ₹25,000 to Sharma Traders in cash")).body.lines[1].accountCode).toBe(cash.code);
    // The bank is not the payee.
    expect((await record("Paid office rent ₹25,000 from HDFC")).body.counterparty).toBeNull();
  });
});
