/**
 * ACC-09 tests: orphan journal line detection, atomic Suspense (999910) repair,
 * INV-1 ledger balance preservation, structured review task, idempotency, and CLI safety guard.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import JournalEntry from "@/models/finance/JournalEntry";
import { findOrphanJournalLines, repairOrphanJournalLines } from "@/lib/accounting/repairOrphans";
import { SUSPENSE_CODE } from "@/lib/accounting/classes/m1Targets";
import { refuseUnsafeOrphanRun } from "@/scripts/accounting/repair-orphans";
import { DOCUMENT_STATUS, VOUCHER_TYPE } from "@/lib/constants/statuses";

const run = process.env.QA_RUN_DB_TESTS === "1";

describe.skipIf(!run)("ACC-09 orphan journal line repair (DB)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([Account.init(), AccountRole.init(), JournalEntry.init()]);
  }, 60_000);

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("dry-run detects orphans without mutating DB; apply re-homes to Suspense 999910, keeps INV-1 ok, and is idempotent", async () => {
    const t = "t-acc09-repair";
    const cash = await Account.create({
      tenantId: t,
      code: "110110",
      accountCode: "110110",
      name: "Cash in hand",
      accountName: "Cash in hand",
      accountClass: "cash",
    });
    const deletedAccountId = new mongoose.Types.ObjectId();

    const je = await JournalEntry.create({
      tenantId: t,
      header: { name: "JE-ORPHAN-1", date: new Date("2026-07-01"), ref: "ORPH-1", journalType: "general" },
      voucherType: VOUCHER_TYPE.JOURNAL,
      status: DOCUMENT_STATUS.POSTED,
      lineIds: [
        { accountId: deletedAccountId, label: "Deleted Expense Line", debit: 1250.5, credit: 0 },
        { accountId: cash._id, label: "Cash Paid", debit: 0, credit: 1250.5 },
      ],
    });

    // 1. Dry run: detects exact orphan without writing anything or creating Suspense
    const dry = await repairOrphanJournalLines(t);
    expect(dry.dryRun).toBe(true);
    expect(dry.applied).toBe(false);
    expect(dry.counts).toMatchObject({ scannedEntries: 1, orphanLines: 1, repairedLines: 0, suspenseCreated: false });
    expect(dry.orphanAccountIds).toEqual([String(deletedAccountId)]);
    expect(dry.totalsMinor).toEqual({ debit: 125050, credit: 0, net: 125050 });
    expect(dry.reviewTask).toBeNull();
    expect(await Account.exists({ tenantId: t, code: SUSPENSE_CODE })).toBeNull();

    // 2. Apply: creates Suspense 999910, re-homes ONLY orphaned line, leaves cash line intact, INV-1 passes
    const applied = await repairOrphanJournalLines(t, { apply: true });
    expect(applied.dryRun).toBe(false);
    expect(applied.applied).toBe(true);
    expect(applied.counts).toMatchObject({ orphanLines: 1, repairedLines: 1, modifiedEntries: 1, suspenseCreated: true });
    expect(applied.suspenseAccount?.code).toBe(SUSPENSE_CODE);
    expect(applied.invariantsAfter?.inv1.ok).toBe(true);
    expect(applied.invariantsAfter?.inv1.tenantDiffMinor).toBe(0);
    expect(applied.reviewTask).toMatchObject({
      type: "orphan_journal_lines_rehomed",
      severity: "high",
      tenantId: t,
      suspenseCode: SUSPENSE_CODE,
      lineCount: 1,
      netDebitMinor: 125050,
      netCreditMinor: 0,
      entriesAffected: 1,
    });

    const refreshed = await JournalEntry.findById(je._id).lean();
    expect(String(refreshed!.lineIds[0].accountId)).toBe(applied.suspenseAccount!.id);
    expect(String(refreshed!.lineIds[1].accountId)).toBe(String(cash._id));
    expect((await findOrphanJournalLines(t)).orphanLines).toHaveLength(0);

    // 3. Re-running apply is idempotent (0 changes, no duplicate Suspense)
    const second = await repairOrphanJournalLines(t, { apply: true });
    expect(second.applied).toBe(false);
    expect(second.counts.repairedLines).toBe(0);
    expect(await Account.countDocuments({ tenantId: t, code: SUSPENSE_CODE })).toBe(1);
  });

  it("F15: a tenant already holding a 1-paisa unbalanced entry is still repaired and gets its review task", async () => {
    const t = "t-acc09-legacy-unbalanced";
    const cash = await Account.create({
      tenantId: t, code: "110110", accountCode: "110110", name: "Cash in hand", accountName: "Cash in hand", accountClass: "cash",
    });
    // Legacy entry posted under the old 0.01 tolerance (before D9): 1 paisa out.
    await JournalEntry.create({
      tenantId: t,
      header: { name: "JE-LEGACY-1", date: new Date("2026-06-01"), journalType: "general" },
      voucherType: VOUCHER_TYPE.JOURNAL,
      status: DOCUMENT_STATUS.POSTED,
      lineIds: [
        { accountId: cash._id, debit: 100.01, credit: 0 },
        { accountId: cash._id, debit: 0, credit: 100 },
      ],
    });
    await JournalEntry.create({
      tenantId: t,
      header: { name: "JE-ORPHAN-2", date: new Date("2026-07-01"), journalType: "general" },
      voucherType: VOUCHER_TYPE.JOURNAL,
      status: DOCUMENT_STATUS.POSTED,
      lineIds: [
        { accountId: new mongoose.Types.ObjectId(), debit: 50, credit: 0 },
        { accountId: cash._id, debit: 0, credit: 50 },
      ],
    });

    const applied = await repairOrphanJournalLines(t, { apply: true });
    expect(applied.counts.repairedLines).toBe(1);
    expect(applied.reviewTask?.lineCount).toBe(1);
    expect(applied.invariantsAfter?.inv1.tenantDiffMinor).toBe(1); // unchanged by the repair
    expect((await findOrphanJournalLines(t)).orphanLines).toHaveLength(0);
  });
});

describe("ACC-09 CLI safety checks", () => {
  it("refuses production Mongo hosts and missing tenant selector", () => {
    expect(
      refuseUnsafeOrphanRun({ MONGODB_URI: "mongodb+srv://u:p@aupulens-erp.uchpvpd.mongodb.net/prod" }, ["--all-tenants"]),
    ).toMatch(/production cluster/i);
    expect(
      refuseUnsafeOrphanRun({ MONGODB_URI: "mongodb+srv://u:p@aupulens-erp.yliw2l1.mongodb.net/prod" }, ["--all-tenants", "--apply"]),
    ).toMatch(/production cluster/i);
    expect(
      refuseUnsafeOrphanRun({ MONGODB_URI: "mongodb://127.0.0.1:27183/aupulens_test_1" }, []),
    ).toMatch(/--tenant=/);
    expect(
      refuseUnsafeOrphanRun({ MONGODB_URI: "mongodb://127.0.0.1:27183/aupulens_test_1" }, ["--all-tenants", "--apply"]),
    ).toBeNull();
  });
});

