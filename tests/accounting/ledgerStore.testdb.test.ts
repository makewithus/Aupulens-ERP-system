import { describe, expect, it, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";
import { performance } from "node:perf_hooks";

vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import Counter from "@/models/shared/Counter";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import {
  createJournalEntry,
  createPostedJournalEntry,
  markJournalsPosted,
  PostingRuleError,
  updateJournalEntry,
} from "@/lib/accounting/posting";
import {
  fiscalYearLabel,
  periodForDate,
  queryJournalLines,
  rebuildLedgerStore,
} from "@/lib/accounting/ledgerStore";
import { DOCUMENT_STATUS, VOUCHER_STATUS } from "@/lib/constants/statuses";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-acc10-ledger-store";
const T_OTHER = "tenant-acc10-other";
const USER = new mongoose.Types.ObjectId().toString();

async function setupTenant(tenantId: string) {
  await applyStartingChart({ tenantId, createdBy: USER, rows: inStartingChart(["trading"]) });
  const cash = await getRoleAccount(tenantId, "cash");
  const bank = await getRoleAccount(tenantId, "bank");
  const rent = await Account.findOne({ tenantId, code: "610310" }).lean<{ _id: mongoose.Types.ObjectId }>();
  const revenue = await getRoleAccount(tenantId, "default_revenue");
  return {
    cashId: String(cash._id),
    bankId: String(bank._id),
    rentId: String(rent!._id),
    revenueId: String(revenue._id),
  };
}

async function clearAllLedgerData() {
  await Promise.all([
    Account.deleteMany({ tenantId: { $in: [T, T_OTHER] } }),
    Counter.deleteMany({ tenantId: { $in: [T, T_OTHER] } }),
    JournalEntry.deleteMany({ tenantId: { $in: [T, T_OTHER] } }),
    JournalLine.deleteMany({ tenantId: { $in: [T, T_OTHER] } }),
    LedgerBalance.deleteMany({ tenantId: { $in: [T, T_OTHER] } }),
  ]);
}

describe.skipIf(!run)("ACC-10: journal_lines, ledger_balances, int64 paise & FY numbering", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([JournalLine.init(), LedgerBalance.init(), JournalEntry.init(), Counter.init()]);
    await clearAllLedgerData();
  });

  afterEach(async () => {
    await clearAllLedgerData();
  });

  afterAll(async () => {
    await clearAllLedgerData();
    await mongoose.connection.close();
  });

  it("AT-23: fiscal-year helper & numbering use Indian Apr-Mar FY of entry accounting date in IST", async () => {
    // 2026-03-31T18:30:00Z is 2026-04-01 00:00 IST -> FY 2026-27
    expect(fiscalYearLabel(new Date("2026-03-31T18:30:00.000Z"))).toBe("2026-27");
    expect(periodForDate(new Date("2026-03-31T18:30:00.000Z"))).toBe("2026-04");
    expect(fiscalYearLabel(new Date("2026-03-31T18:29:59.000Z"))).toBe("2025-26");
    expect(fiscalYearLabel(new Date("2027-03-15T10:00:00.000Z"))).toBe("2026-27");
    expect(fiscalYearLabel(new Date("2027-04-01T10:00:00.000Z"))).toBe("2027-28");

    const { cashId, rentId } = await setupTenant(T);

    const e1 = await createPostedJournalEntry({
      tenantId: T,
      origin: "manual",
      voucherType: "journal",
      createdBy: USER,
      header: { journalType: "general", date: new Date("2026-04-10T06:00:00.000Z") },
      lineIds: [
        { accountId: rentId, debit: 500, credit: 0 },
        { accountId: cashId, debit: 0, credit: 500 },
      ],
    }, null, { emitEvent: false });

    const e2 = await createPostedJournalEntry({
      tenantId: T,
      origin: "manual",
      voucherType: "journal",
      createdBy: USER,
      header: { journalType: "general", date: new Date("2027-03-15T06:00:00.000Z") },
      lineIds: [
        { accountId: rentId, debit: 250, credit: 0 },
        { accountId: cashId, debit: 0, credit: 250 },
      ],
    }, null, { emitEvent: false });

    const eNextFy = await createPostedJournalEntry({
      tenantId: T,
      origin: "manual",
      voucherType: "journal",
      createdBy: USER,
      header: { journalType: "general", date: new Date("2027-04-02T06:00:00.000Z") },
      lineIds: [
        { accountId: rentId, debit: 100, credit: 0 },
        { accountId: cashId, debit: 0, credit: 100 },
      ],
    }, null, { emitEvent: false });

    const rct = await createPostedJournalEntry({
      tenantId: T,
      origin: "banking",
      voucherType: "receipt",
      createdBy: USER,
      header: { journalType: "bank", date: new Date("2026-05-01T06:00:00.000Z") },
      lineIds: [
        { accountId: cashId, debit: 100, credit: 0 },
        { accountId: rentId, debit: 0, credit: 100 },
      ],
    }, null, { emitEvent: false });

    expect(e1.header.name).toBe("JRN/2026-27/0001");
    expect(e2.header.name).toBe("JRN/2026-27/0002");
    expect(eNextFy.header.name).toBe("JRN/2027-28/0001");
    expect(rct.header.name).toBe("RCT/2026-27/0001");
  });

  it("AT-24: drafts assign no counter or ledger rows; posting allocates inside tx and aborted postings leave zero gaps", async () => {
    const { cashId, rentId } = await setupTenant(T);

    // 1. Draft touches neither Counter nor JournalLine nor LedgerBalance
    const draft = await createJournalEntry({
      tenantId: T,
      origin: "manual",
      voucherType: "journal",
      createdBy: USER,
      status: DOCUMENT_STATUS.DRAFT,
      voucherStatus: VOUCHER_STATUS.DRAFT,
      header: { journalType: "general", date: new Date("2026-08-12T06:00:00.000Z") },
      lineIds: [
        { accountId: rentId, debit: 1234.56, credit: 0, dimensions: { costCenterId: "cc-1" } },
        { accountId: cashId, debit: 0, credit: 1234.56, dimensions: { costCenterId: "cc-1" } },
      ],
    });
    expect(draft.header.name).toMatch(/^DRAFT\//);
    expect(await Counter.countDocuments({ tenantId: T })).toBe(0);
    expect(await JournalLine.countDocuments({ tenantId: T })).toBe(0);
    expect(await LedgerBalance.countDocuments({ tenantId: T })).toBe(0);

    // 2. Posting the draft allocates FY 2026-27 #0001 and populates journal_lines + ledger_balances
    await markJournalsPosted(T, [draft._id]);
    const reloaded = await JournalEntry.findById(draft._id).lean<any>();
    expect(reloaded.header.name).toBe("JRN/2026-27/0001");
    expect(await JournalLine.countDocuments({ tenantId: T, journalId: draft._id })).toBe(2);

    // 3. Aborted transaction after creating JE & incrementing Counter rolls back Counter, JE, lines & balances
    await expect(
      runFinancialTransaction(async (tx) => {
        await createPostedJournalEntry({
          tenantId: T,
          origin: "manual",
          voucherType: "journal",
          createdBy: USER,
          header: { journalType: "general", date: new Date("2026-08-13T06:00:00.000Z") },
          lineIds: [
            { accountId: rentId, debit: 999, credit: 0 },
            { accountId: cashId, debit: 0, credit: 999 },
          ],
        }, tx, { emitEvent: false });
        throw new Error("Simulated downstream failure");
      }),
    ).rejects.toThrow("Simulated downstream failure");

    // Next successful post MUST get 0002 (no gap!)
    const nextPosted = await createPostedJournalEntry({
      tenantId: T,
      origin: "manual",
      voucherType: "journal",
      createdBy: USER,
      header: { journalType: "general", date: new Date("2026-08-14T06:00:00.000Z") },
      lineIds: [
        { accountId: rentId, debit: 100, credit: 0 },
        { accountId: cashId, debit: 0, credit: 100 },
      ],
    }, null, { emitEvent: false });
    expect(nextPosted.header.name).toBe("JRN/2026-27/0002");

    // Rejected posting in enforce mode also leaves no counter gap
    const prevMode = process.env.POSTING_GUARD_MODE;
    process.env.POSTING_GUARD_MODE = "enforce";
    try {
      const err = await createPostedJournalEntry({
        tenantId: T,
        origin: "manual",
        voucherType: "journal",
        createdBy: USER,
        header: { journalType: "general", date: new Date("2026-08-15T06:00:00.000Z") },
        lineIds: [
          { accountId: new mongoose.Types.ObjectId().toString(), debit: 50, credit: 0 },
          { accountId: cashId, debit: 0, credit: 50 },
        ],
      }, null, { emitEvent: false }).catch((e) => e);
      expect(err).toBeInstanceOf(PostingRuleError);
    } finally {
      if (prevMode === undefined) delete process.env.POSTING_GUARD_MODE;
      else process.env.POSTING_GUARD_MODE = prevMode;
    }

    const afterReject = await createPostedJournalEntry({
      tenantId: T,
      origin: "manual",
      voucherType: "journal",
      createdBy: USER,
      header: { journalType: "general", date: new Date("2026-08-16T06:00:00.000Z") },
      lineIds: [
        { accountId: rentId, debit: 50, credit: 0 },
        { accountId: cashId, debit: 0, credit: 50 },
      ],
    }, null, { emitEvent: false });
    expect(afterReject.header.name).toBe("JRN/2026-27/0003");
  });

  it("F14: posting a draft whose form echoes header.name DRAFT/... still gets the FY number", async () => {
    const { cashId, rentId } = await setupTenant(T);
    const draft = await createJournalEntry({
      tenantId: T,
      origin: "manual",
      voucherType: "journal",
      createdBy: USER,
      status: DOCUMENT_STATUS.DRAFT,
      voucherStatus: VOUCHER_STATUS.DRAFT,
      header: { journalType: "general", date: new Date("2026-09-01T06:00:00.000Z") },
      lineIds: [
        { accountId: rentId, debit: 10, credit: 0 },
        { accountId: cashId, debit: 0, credit: 10 },
      ],
    });
    expect(draft.header.name).toMatch(/^DRAFT\//);

    // The journal-entries page PATCHes the whole form, header.name included.
    const header = { ...(draft.toObject() as any).header };
    const posted = await updateJournalEntry(T, draft._id, {
      header,
      status: DOCUMENT_STATUS.POSTED,
      voucherStatus: VOUCHER_STATUS.POSTED,
    });
    expect(posted?.header.name).toBe("JRN/2026-27/0001");
    expect(await JournalLine.countDocuments({ tenantId: T, journalId: draft._id })).toBe(2);
  });

  it("AT-25 & int64 paise: rebuildLedgerStore reproduces live incremental store to the paisa without touching other tenants", async () => {
    const a = await setupTenant(T);
    const b = await setupTenant(T_OTHER);

    // Concurrent mixed-series posts onto a fresh account
    await Promise.all([
      createPostedJournalEntry({
        tenantId: T,
        origin: "manual",
        voucherType: "journal",
        createdBy: USER,
        header: { journalType: "general", date: new Date("2026-05-05T06:00:00.000Z") },
        lineIds: [
          { accountId: a.rentId, debit: 19999.99, credit: 0, dimensions: { departmentId: "ops" } },
          { accountId: a.cashId, debit: 0, credit: 19999.99, dimensions: { departmentId: "ops" } },
        ],
      }, null, { emitEvent: false }),
      createPostedJournalEntry({
        tenantId: T,
        origin: "banking",
        voucherType: "receipt",
        createdBy: USER,
        header: { journalType: "bank", date: new Date("2026-05-05T06:00:00.000Z") },
        lineIds: [
          { accountId: a.cashId, debit: 100.01, credit: 0 },
          { accountId: a.revenueId, debit: 0, credit: 100.01 },
        ],
      }, null, { emitEvent: false }),
      createPostedJournalEntry({
        tenantId: T,
        origin: "banking",
        voucherType: "payment",
        createdBy: USER,
        header: { journalType: "bank", date: new Date("2026-06-15T06:00:00.000Z") },
        lineIds: [
          { accountId: a.rentId, debit: 500.25, credit: 0 },
          { accountId: a.bankId, debit: 0, credit: 500.25 },
        ],
      }, null, { emitEvent: false }),
    ]);

    // Other tenant's lines must survive rebuild of T
    await createPostedJournalEntry({
      tenantId: T_OTHER,
      origin: "manual",
      voucherType: "journal",
      createdBy: USER,
      header: { journalType: "general", date: new Date("2026-05-10T06:00:00.000Z") },
      lineIds: [
        { accountId: b.rentId, debit: 777, credit: 0 },
        { accountId: b.cashId, debit: 0, credit: 777 },
      ],
    }, null, { emitEvent: false });

    const normalizeLines = (rows: any[]) =>
      rows.map((r) => ({
        journalId: String(r.journalId),
        lineIndex: r.lineIndex,
        accountId: String(r.accountId),
        debitMinor: r.debitMinor,
        creditMinor: r.creditMinor,
        netMinor: r.netMinor,
        period: r.period,
        fiscalYear: r.fiscalYear,
        dimsKey: r.dimsKey,
      }));
    const normalizeBalances = (rows: any[]) =>
      rows.map((r) => ({
        accountId: String(r.accountId),
        period: r.period,
        fiscalYear: r.fiscalYear,
        dimsKey: r.dimsKey,
        currency: r.currency,
        debitMinor: r.debitMinor,
        creditMinor: r.creditMinor,
        netMinor: r.netMinor,
        lineCount: r.lineCount,
      }));

    const liveLines = await JournalLine.find({ tenantId: T }).sort({ journalId: 1, lineIndex: 1 }).lean();
    const liveBalances = await LedgerBalance.find({ tenantId: T }).sort({ accountId: 1, period: 1, dimsKey: 1 }).lean();

    expect(liveLines.every((l) => Number.isSafeInteger(l.debitMinor) && Number.isSafeInteger(l.creditMinor))).toBe(true);
    expect(liveBalances.every((bal) => Number.isSafeInteger(bal.netMinor))).toBe(true);
    expect(liveLines.find((l) => l.debitMinor === 1999999)).toBeTruthy();

    const rebuildStats = await rebuildLedgerStore(T);
    expect(rebuildStats).toMatchObject({
      tenantId: T,
      entriesProcessed: 3,
      linesWritten: 6,
      debitTotalMinor: 1999999 + 10001 + 50025,
      creditTotalMinor: 1999999 + 10001 + 50025,
    });

    const rebuiltLines = await JournalLine.find({ tenantId: T }).sort({ journalId: 1, lineIndex: 1 }).lean();
    const rebuiltBalances = await LedgerBalance.find({ tenantId: T }).sort({ accountId: 1, period: 1, dimsKey: 1 }).lean();

    expect(normalizeLines(rebuiltLines)).toEqual(normalizeLines(liveLines));
    expect(normalizeBalances(rebuiltBalances)).toEqual(normalizeBalances(liveBalances));

    // T_OTHER unaffected
    expect(await JournalLine.countDocuments({ tenantId: T_OTHER })).toBe(2);
    expect(await LedgerBalance.countDocuments({ tenantId: T_OTHER })).toBe(2);
  });

  it("AT-26: paginated query over 100,000 journal_lines for one account uses index (p95 < 500ms)", { timeout: 60000 }, async () => {
    const accId = new mongoose.Types.ObjectId();
    const total = 100_000;
    const chunkSize = 10_000;
    const baseMs = Date.UTC(2026, 3, 1);

    for (let offset = 0; offset < total; offset += chunkSize) {
      const docs = Array.from({ length: chunkSize }, (_, i) => {
        const idx = offset + i;
        const accountingDate = new Date(baseMs + (idx % 360) * 86_400_000);
        return {
          tenantId: T,
          entityId: null,
          journalId: new mongoose.Types.ObjectId(),
          lineIndex: 0,
          journalNumber: `GEN/2026-27/${String(idx + 1).padStart(6, "0")}`,
          voucherType: "journal",
          origin: "manual",
          accountingDate,
          fiscalYear: "2026-27",
          period: periodForDate(accountingDate),
          accountId: accId,
          accountCode: "610310",
          accountClass: "operating_expense",
          internalGroup: "EXPENSE",
          partyId: null,
          partyType: null,
          currency: "INR",
          debitMinor: 10000,
          creditMinor: 0,
          netMinor: 10000,
          dimensions: {},
          dimsKey: "default",
          sourceDocument: null,
          sourceId: null,
          label: "Perf probe line",
          taxId: null,
          postedAt: accountingDate,
        };
      });
      await JournalLine.collection.insertMany(docs, { ordered: false });
    }

    const from = new Date(baseMs + 30 * 86_400_000);
    const to = new Date(baseMs + 180 * 86_400_000);

    // Confirm index plan uses non-blocking IXSCAN without in-memory SORT or COLLSCAN
    const plan: any = await JournalLine.collection
      .find({ tenantId: T, accountId: accId, accountingDate: { $gte: from, $lte: to } })
      .sort({ accountingDate: 1, _id: 1 })
      .limit(50)
      .explain("executionStats");
    const planText = JSON.stringify(plan.queryPlanner?.winningPlan ?? {});
    expect(planText).toContain("IXSCAN");
    expect(planText).not.toContain("COLLSCAN");
    expect(planText).not.toContain('"stage":"SORT"');

    const timings: number[] = [];
    for (let runIdx = 0; runIdx < 20; runIdx += 1) {
      const t0 = performance.now();
      const pageRes = await queryJournalLines(
        T,
        { accountId: accId, from, to },
        { page: runIdx + 1, limit: 50 },
      );
      timings.push(performance.now() - t0);
      expect(pageRes.items).toHaveLength(50);
    }

    timings.sort((x, y) => x - y);
    const p95 = timings[Math.floor(timings.length * 0.95) - 1] ?? timings[timings.length - 1];
    expect(p95).toBeLessThan(500);
  });
});
