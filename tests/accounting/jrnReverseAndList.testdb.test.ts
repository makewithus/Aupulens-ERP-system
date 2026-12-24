/**
 * JRN-03/04 (§61.12.7) through the real routes: Reverse on a date, the job that posts it, the needs-action list and the
 * sentence that fills the form. Real disposable MongoDB (replica set); skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

const T = "tenant-jrn-rev";
const USER = new mongoose.Types.ObjectId().toString();
vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: USER, tenantId: T, role: "finance", name: "Asha", email: "a@test.local" } }) }));

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import TransactionLock from "@/models/finance/TransactionLock";
import Organization from "@/models/admin/Organization";
import User from "@/models/auth/User";
import AiSchedule from "@/models/ai/AiSchedule";
import CommandRun from "@/models/ai/CommandRun";
import { POST as create, GET as list } from "@/app/api/finance/journal-entries/route";
import { PATCH as patch } from "@/app/api/finance/journal-entries/[id]/route";
import { POST as reverse } from "@/app/api/finance/journal-entries/[id]/reverse/route";
import { POST as command } from "@/app/api/v2/commands/route";
import { POST as rejectCommand } from "@/app/api/v2/commands/[id]/reject/route";
import { fillFromRun } from "@/components/accounting/JournalSentenceBox";
import { runDueReversals } from "@/lib/accounting/scheduledReversals";
import { businessDate } from "@/lib/accounting/reportDate";
import { journalNeeds } from "@/lib/finance/journalForm";

const run = process.env.QA_RUN_DB_TESTS === "1";
const req = (body?: unknown) => new NextRequest("http://localhost/x", { method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const params = (id: unknown) => ({ params: Promise.resolve({ id: String(id) }) });
const read = async (res: Response) => ({ status: res.status, json: await res.json() });
const day = (offset: number) => businessDate(new Date(Date.now() + offset * 86_400_000))!;

describe.skipIf(!run)("JRN-03/04 reversal dates and the journal list", () => {
  let rent: string, bank: string;
  const entry = (extra: object = {}, date = day(-10)) => ({
    header: { date, journalType: "general" }, status: "posted",
    lineIds: [{ accountId: rent, debit: 700, credit: 0, label: "Electricity" }, { accountId: bank, debit: 0, credit: 700, label: "Electricity" }], ...extra,
  });
  const make = async (extra: object = {}, date?: string) => {
    const r = await read(await create(req(entry(extra, date))));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    return r.json;
  };
  const stored = (id: unknown) => JournalEntry.findOne({ _id: id, tenantId: T }).lean<any>();
  const view = async (v: string) => (await read(await list(new NextRequest(`http://localhost/x?limit=100${v ? `&view=${v}` : ""}`)))).json;

  beforeAll(async () => {
    await connectDB();
    await Organization.collection.insertOne({ name: "JRN", subdomain: T, isActive: true, ownerUserId: new mongoose.Types.ObjectId(USER), settings: { country: "India" } } as any);
    await User.collection.insertOne({ _id: new mongoose.Types.ObjectId(USER), tenantId: T, name: "Asha", email: "a@test.local", role: "finance", isActive: true } as any);
    const mk = async (code: string, name: string, accountClass: string) => String((await Account.create({ tenantId: T, code, name, accountName: name, accountClass, isPosting: true }))._id);
    rent = await mk("711001", "Audit Fee", "other_expense");
    bank = await mk("111001", "HDFC", "bank");
    await mk("211001", "Accrued expenses", "accrued_expense");
  }, 60_000);
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("posts the reversal on its day: at once when due, by the job later, once only", async () => {
    const past = await make({ reverseOn: day(-3) });
    expect(past.isReversed).toBe(true);
    const mirror = await stored(past.reversalEntryId);
    expect(businessDate(mirror.header.date)).toBe(day(-3));
    expect(mirror.lineIds.map((l: any) => [l.debit, l.credit])).toEqual([[0, 700], [700, 0]]);

    const later = await make({ reverseOn: day(5) });
    expect(later.isReversed).toBeFalsy();
    expect((await runDueReversals()).reversed).toBe(0);
    const sixDaysOn = new Date(Date.now() + 6 * 86_400_000);
    expect(await runDueReversals(sixDaysOn)).toMatchObject({ due: 1, reversed: 1, overdue: 0 });
    expect(await runDueReversals(sixDaysOn)).toMatchObject({ due: 0, reversed: 0 });
    expect(await JournalEntry.countDocuments({ tenantId: T, reversedEntryId: later._id })).toBe(1);
  });

  it("refuses a reversal date that is not after the entry, on create and on posting a draft", async () => {
    expect((await create(req(entry({ reverseOn: day(-10) })))).status).toBe(400);
    expect((await create(req(entry({ reverseOn: "1 December" })))).status).toBe(400);
    const draft = await make({ status: "draft" });
    expect((await patch(req({ status: "posted", reverseOn: day(-11) }), params(draft._id))).status).toBe(400);
    const r = await read(await patch(req({ status: "posted", reverseOn: day(-2) }), params(draft._id)));
    expect(r.json, JSON.stringify(r.json)).toMatchObject({ status: "posted", isReversed: true });
  });

  it("the reverse route takes a day: past posts there, later is planned and can be cancelled, none means today", async () => {
    const a = await make();
    expect((await reverse(req({ date: day(-11) }), params(a._id))).status).toBe(400);
    const back = await read(await reverse(req({ date: day(-4) }), params(a._id)));
    expect(businessDate(back.json.reversalEntry.header.date)).toBe(day(-4));

    const b = await make();
    expect((await read(await reverse(req({ date: day(20) }), params(b._id)))).json).toMatchObject({ reverseOn: day(20) });
    expect((await stored(b._id)).isReversed).toBeFalsy();
    expect((await reverse(req({ date: null }), params(b._id))).status).toBe(200);
    expect((await stored(b._id)).reverseOn).toBeUndefined();
    const now = await read(await reverse(req(), params(b._id)));
    expect(businessDate(now.json.reversalEntry.header.date)).toBe(day(0));
  });

  it("the list opens on what needs action, and gives each row its reason; a locked reversal stays there as overdue", async () => {
    await JournalEntry.collection.deleteMany({ tenantId: T });
    const draft = await make({ status: "draft" });
    await make();
    const planned = await make({ reverseOn: day(9) });
    await JournalEntry.collection.insertOne({ tenantId: T, header: { name: "REJ", date: new Date(), journalType: "general" }, status: "draft", voucherStatus: "rejected", approvalDetails: { reason: "No bill" }, lineIds: [], createdAt: new Date() } as any);
    await JournalEntry.collection.insertOne({ tenantId: T, header: { name: "CAN", date: new Date(), journalType: "general" }, status: "cancelled", voucherStatus: "cancelled", lineIds: [], createdAt: new Date() } as any);
    const lateId = (await make({ reverseOn: day(9) }))._id;
    await JournalEntry.collection.updateOne({ _id: new mongoose.Types.ObjectId(String(lateId)) }, { $set: { reverseOn: day(-1) } });
    await TransactionLock.create({ tenantId: T, module: "accountant", isLocked: true, lockedUpToDate: new Date() } as any);
    expect(await runDueReversals()).toMatchObject({ due: 1, reversed: 0, overdue: 1 });
    expect((await stored(lateId)).isReversed).toBeFalsy();
    await TransactionLock.deleteMany({ tenantId: T });

    const [all, action] = [await view(""), await view("action")];
    const expected = all.items.filter((i: any) => journalNeeds(i, day(0))).map((i: any) => i._id).sort();
    expect(action.items.map((i: any) => i._id).sort()).toEqual(expected);
    expect(action.total).toBe(3);
    const reason = (id: unknown) => journalNeeds(action.items.find((i: any) => i._id === String(id)), day(0));
    expect(reason(draft._id)).toBe("Draft, not posted.");
    expect(reason(lateId)).toMatch(/has not posted/);
    expect(action.items.map((i: any) => journalNeeds(i, day(0)))).toContain("Rejected: No bill. Correct it and post it again.");

    await AiSchedule.collection.insertMany([
      { tenantId: T, scheduleType: "prepaid", status: "approved", frequency: "monthly", totalAmount: 12000 },
      { tenantId: "someone-else", scheduleType: "prepaid", status: "approved", frequency: "monthly", totalAmount: 1 },
    ] as any);
    const recurring = await view("recurring");
    expect(recurring.items.map((i: any) => i._id).sort()).toEqual([String(planned._id), String(lateId)].sort());
    expect(recurring.schedules.map((s: any) => s.totalAmount)).toEqual([12000]);
    expect((await view("action")).schedules).toBeUndefined();
  });

  it("a sentence fills the form's lines, and the closed command posts nothing", async () => {
    const before = await JournalEntry.countDocuments({ tenantId: T });
    const res = await read(await command(req({ text: "Accrue ₹45,000 audit fee" })));
    expect(res.json.outcome, JSON.stringify(res.json)).toBe("proposed");
    const filled = fillFromRun(res.json.run, "Accrue ₹45,000 audit fee", day(30));
    expect(filled).toMatchObject({ fill: { reverseOn: day(30), lineIds: [{ accountId: rent, debit: 45000, credit: 0 }, { debit: 0, credit: 45000 }] } });
    expect((await rejectCommand(req({ reason: "x" }), params(res.json.run._id) as any)).status).toBe(200);
    expect((await CommandRun.findById(res.json.run._id).lean<any>()).state).toBe("rejected");
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(before);
  });
});
