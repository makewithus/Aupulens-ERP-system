/**
 * JRN-09, EXP-AT-030 (§61.12.8): month-end entries post once per period, whoever asks and however often; a locked period
 * saves nothing. Revaluation once per month is covered in corS1Blockers (S1-3).
 * DB: disposable local replica set only (QA_DISPOSABLE_MONGO_PORT=27183 QA_RUN_DB_TESTS=1).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

let user: { id: string; tenantId: string; role: string; name: string; email: string };
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user })) }));

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import AiSchedule from "@/models/ai/AiSchedule";
import KillSwitch from "@/models/ai/KillSwitch";
import Organization from "@/models/admin/Organization";
import User from "@/models/auth/User";
import Account from "@/models/finance/Account";
import AllocationSchedule from "@/models/finance/AllocationSchedule";
import Asset from "@/models/finance/Asset";
import JournalEntry from "@/models/finance/JournalEntry";
import TransactionLock from "@/models/finance/TransactionLock";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { createAllocationSchedule } from "@/lib/accounting/allocations";
import { createPostedJournalEntry, reverseJournal } from "@/lib/accounting/posting";
import { runDueSchedules } from "@/lib/accounting/scheduledEntries";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { POST as approveSchedule } from "@/app/api/finance/schedules/[id]/approve/route";
import { POST as allocations } from "@/app/api/finance/allocations/route";
import { POST as computeDepreciation } from "@/app/api/finance/assets/compute/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const RUN = Date.now().toString(36);
const req = (body: unknown = {}) => new Request("http://localhost/x", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) as any;
const params = (id: unknown) => ({ params: Promise.resolve({ id: String(id) }) });
const read = async (res: Response) => ({ status: res.status, json: await res.json() });
const lock = (T: string, date: string) => TransactionLock.create({ tenantId: T, module: "accountant", isLocked: true, lockedUpToDate: new Date(date), createdBy: user.id } as any);

/** A new company with every agent stopped. */
async function company(tag: string) {
  const T = `t-jrn9-${tag}-${RUN}`;
  user = { id: new mongoose.Types.ObjectId().toString(), tenantId: T, role: "finance", name: "U", email: "u@example.test" };
  await Organization.create({ name: T, subdomain: T, ownerUserId: user.id, isActive: true, settings: {} });
  await User.create({ _id: user.id, tenantId: T, name: "U", email: `u@${T}.test`, password: "Password123!", phone: "9876543210", role: "finance", status: "active" } as any);
  await applyStartingChart({ tenantId: T, createdBy: user.id, rows: inStartingChart(["ind-as"]) });
  await KillSwitch.collection.insertOne({ tenantId: T, scope: "tenant", targetKey: "*", active: true, reason: "AI off" } as any);
  return T;
}
const schedule = (T: string, over: Record<string, unknown>) => AiSchedule.create({
  tenantId: T, status: "draft", startDate: new Date("2026-08-01"), endDate: new Date("2026-11-30"), frequency: "monthly", basis: "stated", createdByWorkflow: "test", nextRunDate: new Date("2026-08-31"), ...over,
} as any);

describe.skipIf(!run)("JRN-09 month-end entries post once per period", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([JournalEntry, Account, AllocationSchedule, AiSchedule].map((m: any) => m.init()));
  }, 120_000);
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }, 60_000);

  it("a prepaid schedule posts nothing until approved, then each due month once, with a locked month waiting", async () => {
    const T = await company("prepaid");
    const s = await schedule(T, {
      scheduleType: "prepaid", sourceRef: { model: "Invoice", id: new mongoose.Types.ObjectId().toString() }, totalAmount: 400, remaining: 400,
      debitAccountId: (await getRoleAccount(T, "default_expense"))._id, creditAccountId: (await getRoleAccount(T, "bank"))._id,
      periods: ["2026-08-31", "2026-09-30", "2026-10-31", "2099-11-30"].map((d) => ({ periodKey: d.slice(0, 7), dueDate: new Date(d), amount: 100, status: "pending" })),
    });
    await runDueSchedules();
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(0);

    const august = await lock(T, "2026-08-31");
    const approvals = await Promise.all([1, 2].map(async () => read(await approveSchedule(req(), params(s._id)))));
    expect(approvals.map((r) => r.status).sort(), JSON.stringify(approvals)).toEqual([200, 409]);
    expect(approvals.find((r) => r.status === 200)!.json).toMatchObject({ posted: 2, held: [expect.stringMatching(/2026-08.*locked/i)] });
    const waiting = await AiSchedule.findById(s._id).lean<any>();
    expect(waiting.periods.map((p: any) => p.status)).toEqual(["pending", "posted", "posted", "pending"]);
    expect(waiting.periods[0].journalEntryId).toBeUndefined();

    await TransactionLock.deleteOne({ _id: august._id });
    await Promise.all([runDueSchedules(), runDueSchedules(), runDueSchedules()]);
    await runDueSchedules();
    const done = await AiSchedule.findById(s._id).lean<any>();
    const journals = await JournalEntry.find({ tenantId: T, status: "posted" }).lean<any[]>();
    expect(journals).toHaveLength(3);
    expect(done).toMatchObject({ status: "approved", recognisedToDate: 300, remaining: 100 });
    expect(new Set(done.periods.slice(0, 3).map((p: any) => String(p.journalEntryId)))).toEqual(new Set(journals.map((j) => String(j._id))));
    expect(journals.every((j) => j.source.docId === String(s._id))).toBe(true);
  }, 90_000);

  it("depreciation: the Fixed assets screen and the schedule at the same moment post one entry for the month", async () => {
    const T = await company("dep");
    const ppe = (await Account.findOne({ tenantId: T, code: "120110" }).lean<any>())._id;
    const expense = (await Account.findOne({ tenantId: T, accountClass: "depreciation_expense" }).lean<any>())._id;
    const contra = (await Account.findOne({ tenantId: T, accountClass: "accumulated_depreciation" }).lean<any>())?._id ?? ppe;
    await createPostedJournalEntry({
      tenantId: T, origin: "purchase", voucherType: "journal", createdBy: user.id, header: { date: new Date("2026-07-10"), journalType: "general" },
      lineIds: [{ accountId: ppe, label: "Cost", debit: 12_000, credit: 0 }, { accountId: (await getRoleAccount(T, "bank"))._id, label: "Cost", debit: 0, credit: 12_000 }],
    } as any);
    const asset = await Asset.create({
      tenantId: T, name: "Machine", purchaseDate: new Date("2026-08-01"), originalValue: 12_000, salvageValue: 0, method: "linear", durationYears: 1,
      accounts: { assetAccountId: ppe, depreciationAccountId: expense }, status: "running",
    } as any);
    const s = await schedule(T, {
      scheduleType: "depreciation", sourceRef: { model: "Asset", id: String(asset._id) }, totalAmount: 1000, remaining: 1000, debitAccountId: expense, creditAccountId: contra,
      periods: [{ periodKey: "2026-08", dueDate: new Date("2026-08-31"), amount: 1000, status: "pending" }],
    });
    const [screen, approved] = await Promise.all([
      computeDepreciation(req({ assetId: asset._id, date: "2026-08-31" })).then(read),
      approveSchedule(req(), params(s._id)).then(read),
    ]);
    expect([200, 409], JSON.stringify(screen.json)).toContain(screen.status);
    expect(approved.status, JSON.stringify(approved.json)).toBe(200);
    await runDueSchedules();
    expect(await JournalEntry.countDocuments({ tenantId: T, origin: "depreciation", status: "posted" })).toBe(1);
    expect((await computeDepreciation(req({ assetId: asset._id, date: "2026-08-31" }))).status).toBe(409);
  }, 90_000);

  it("a recurring allocation: two runs at once under different references post one, a locked month none, a reversed one may run again", async () => {
    const T = await company("alloc");
    const s = await createAllocationSchedule(T, {
      name: "Rent", targetAccountId: String((await getRoleAccount(T, "default_expense"))._id), offsetAccountId: String((await getRoleAccount(T, "bank"))._id),
      driverType: "area", targets: [{ label: "A", weight: 60, dimensions: {} }, { label: "B", weight: 40, dimensions: {} }], createdBy: user.id,
    });
    const go = async (date: string, ref?: string) => read(await allocations(req({ action: "run", scheduleId: String(s._id), poolMinor: 100_001, date, ref })));
    const both = await Promise.all([go("2026-10-15", "ONE"), go("2026-10-20", "TWO")]);
    expect(both.map((r) => r.status).sort(), JSON.stringify(both)).toEqual([200, 409]);
    const [journal, ...more] = await JournalEntry.find({ tenantId: T }).lean<any[]>();
    expect(more).toHaveLength(0);
    expect(journal.source.docId).toBe(String(s._id));
    expect(String((await AllocationSchedule.findById(s._id).lean<any>()).lastJournalId)).toBe(String(journal._id));

    await lock(T, "2026-09-30");
    expect((await go("2026-09-15")).status).toBe(403);
    expect((await go("not a date")).status).toBe(400);
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(1);

    await reverseJournal(T, journal._id, { date: new Date("2026-10-25"), ref: "undo" });
    expect((await go("2026-10-28")).status).toBe(200);
    expect((await go("2026-10-29")).status).toBe(409);
  }, 60_000);
});
