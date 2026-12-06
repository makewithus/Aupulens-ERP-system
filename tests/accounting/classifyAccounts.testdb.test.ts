/**
 * ACC-07 dry run on a real disposable MongoDB. Skipped unless QA_RUN_DB_TESTS=1.
 * A workspace with both old charts (legacy + feature seeder, as signup leaves it) is classified, its duplicates
 * found, its journal history counted, and nothing in the database changes.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import JournalEntry from "@/models/finance/JournalEntry";
import { ensureChartOfAccounts } from "@/lib/accounting/coa-seeder";
import { seedNewChartOfAccounts } from "@/lib/accounting/coa-feature-seeder";
import { buildClassificationReport } from "@/lib/accounting/classifyAccounts";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";

const run = process.env.QA_RUN_DB_TESTS === "1";
const USER = new mongoose.Types.ObjectId().toString();
const T = "t-classify-signup";

describe.skipIf(!run)("Account classification dry run (ACC-07)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([Account.init(), AccountRole.init(), JournalEntry.init()]);
    await ensureChartOfAccounts(T, USER);
    await seedNewChartOfAccounts(T, USER);
    const ar = await Account.findOne({ tenantId: T, code: "1200" }).lean<any>();
    const sales = await Account.findOne({ tenantId: T, code: "4100" }).lean<any>();
    // raw history rows (the posting path is not under test): one posted, one draft, one line on a deleted account
    await JournalEntry.collection.insertMany([
      { tenantId: T, header: { name: "JV-T1" }, status: DOCUMENT_STATUS.POSTED, lineIds: [
        { accountId: ar._id, debit: 1180.5, credit: 0 }, { accountId: sales._id, debit: 0, credit: 1180.5 }] },
      { tenantId: T, header: { name: "JV-T2" }, status: "draft", lineIds: [
        { accountId: ar._id, debit: 10, credit: 0 }, { accountId: new mongoose.Types.ObjectId(), debit: 0, credit: 10 }] },
    ]);
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("classifies the signup chart, finds its duplicates and counts history, writing nothing", async () => {
    const before = await Account.find({ tenantId: T }).sort({ _id: 1 }).lean();
    const r = await buildClassificationReport(T, new Date("2026-12-06T00:00:00Z"));

    expect(r.summary.accounts).toBe(before.length);
    expect(r.summary.keep + r.summary.classify + r.summary.merge + r.summary.review).toBe(before.length);

    const ar = r.accounts.find((a) => a.code === "1200")!;
    expect(ar).toMatchObject({ proposedClass: "trade_receivable", usage: { postedLines: 1, draftLines: 1, debitMinor: 118_050, creditMinor: 0 } });
    expect(r.accounts.find((a) => a.code === "4100")!.usage).toMatchObject({ creditMinor: 118_050, hasHistory: true });
    expect(r.orphanLines.count).toBe(1);

    // both charts carry Accounts Receivable / Accounts Payable; the one with history survives
    const arGroup = r.duplicates.find((g) => g.kind === "name" && g.key === "accounts receivable")!;
    expect(arGroup.accountIds).toHaveLength(2);
    expect(arGroup.survivorId).toBe(ar.accountId);
    expect(r.duplicates.some((g) => g.kind === "name" && g.key === "accounts payable")).toBe(true);
    expect(r.duplicates.some((g) => g.kind === "control_class" && g.key === "share_capital")).toBe(true);

    // read-only: accounts unchanged, no roles saved
    expect(await Account.find({ tenantId: T }).sort({ _id: 1 }).lean()).toEqual(before);
    expect(await AccountRole.countDocuments({ tenantId: T })).toBe(0);
  });

  it("an empty workspace gives an empty report", async () => {
    const r = await buildClassificationReport("t-classify-empty");
    expect(r.summary).toMatchObject({ accounts: 0, duplicateGroups: 0 });
    expect(r.orphanLines.count).toBe(0);
  });
});
