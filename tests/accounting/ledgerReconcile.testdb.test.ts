import { describe, expect, it, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import Counter from "@/models/shared/Counter";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import Organization from "@/models/admin/Organization";
import PlatformAlert from "@/models/platform/PlatformAlert";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { rebuildLedgerStore } from "@/lib/accounting/ledgerStore";
import { checkLedgerInvariants } from "@/lib/accounting/invariants";
import { reconcileTenantLedger } from "@/lib/accounting/ledgerReconcile";
import { runLedgerReconcileJob } from "@/jobs/ledgerReconcile";
import { cutOverTenantLedger } from "@/lib/accounting/ledgerCutover";
import { PLATFORM_ALERT_TYPE, PLATFORM_SEVERITY } from "@/lib/constants/statuses";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T1 = "tenant-acc11-clean";
const T2 = "tenant-acc11-drifted";
const T3 = "tenant-acc11-legacy";
const USER = new mongoose.Types.ObjectId().toString();

async function seedPostedActivity(tenantId: string) {
  await applyStartingChart({ tenantId, createdBy: USER, rows: inStartingChart([]) });
  const cash = await getRoleAccount(tenantId, "cash");
  const rent = await Account.findOne({ tenantId, code: "610310" }).lean<any>();
  await createPostedJournalEntry({
    tenantId,
    origin: "manual",
    voucherType: "journal",
    createdBy: USER,
    header: { journalType: "general", date: new Date("2026-07-10T06:00:00.000Z") },
    lineIds: [
      { accountId: rent._id, debit: 1500.25, credit: 0 },
      { accountId: cash._id, debit: 0, credit: 1500.25 },
    ],
  }, null, { emitEvent: false });
  return { cashId: String(cash._id), rentId: String(rent._id) };
}

async function cleanup() {
  await Promise.all([
    Account.deleteMany({ tenantId: { $in: [T1, T2, T3] } }),
    Counter.deleteMany({ tenantId: { $in: [T1, T2, T3] } }),
    JournalEntry.deleteMany({ tenantId: { $in: [T1, T2, T3] } }),
    JournalLine.deleteMany({ tenantId: { $in: [T1, T2, T3] } }),
    LedgerBalance.deleteMany({ tenantId: { $in: [T1, T2, T3] } }),
    Organization.deleteMany({ subdomain: { $in: [T1, T2, T3] } }),
    PlatformAlert.deleteMany({ tenantId: { $in: [T1, T2, T3] } }),
  ]);
}

describe.skipIf(!run)("ACC-11: INV-3 and nightly ledger reconciliation job", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([
      JournalLine.init(),
      LedgerBalance.init(),
      PlatformAlert.init(),
      Organization.init(),
    ]);
    await cleanup();
  });

  afterEach(async () => {
    await cleanup();
  });

  afterAll(async () => {
    await cleanup();
    await mongoose.connection.close();
  });

  it("passes cleanly when posted journals, journal_lines, and ledger_balances match", async () => {
    await seedPostedActivity(T1);

    const inv = await checkLedgerInvariants(T1);
    expect(inv.ok).toBe(true);
    expect(inv.inv3).toMatchObject({
      ok: true,
      entryDebitMinor: 150025,
      lineDebitMinor: 150025,
      balanceDebitMinor: 150025,
      entryLineCount: 2,
      lineCount: 2,
      balanceLineCount: 2,
    });

    const res = await reconcileTenantLedger(T1);
    expect(res.ok).toBe(true);
    expect(res.alertAction).toBe("none");
    expect(await PlatformAlert.countDocuments({ tenantId: T1 })).toBe(0);
  });

  it("detects a seeded 1-paisa diff in ledger_balances, emits one deduped CRITICAL alert, and resolves after rebuild", async () => {
    const { rentId } = await seedPostedActivity(T2);
    // D13: INV-3 alerts only for tenants cut over to the ledger store.
    await Organization.create({ name: "Drifted Org", subdomain: T2, ownerUserId: USER, settings: { ledger: { v2: { reports: true } } } });

    // Deliberately drift ledger_balances by 1 paisa (simulating projection drift)
    await LedgerBalance.updateOne(
      { tenantId: T2, accountId: new mongoose.Types.ObjectId(rentId) },
      { $inc: { debitMinor: 1, netMinor: 1 } },
    );

    const inv = await checkLedgerInvariants(T2);
    expect(inv.inv3.ok).toBe(false);
    expect(inv.inv3.linesVsBalancesDiffs).toHaveLength(1);
    expect(inv.inv3.linesVsBalancesDiffs[0]).toMatchObject({
      accountId: rentId,
      expectedDebitMinor: 150025,
      actualDebitMinor: 150026,
    });

    const first = await reconcileTenantLedger(T2);
    expect(first.ok).toBe(false);
    expect(first.alertAction).toBe("raised");
    const alerts = await PlatformAlert.find({
      tenantId: T2,
      alertType: PLATFORM_ALERT_TYPE.LEDGER_RECONCILIATION_MISMATCH,
    }).lean();
    expect(alerts).toHaveLength(1);
    expect(alerts[0].severity).toBe(PLATFORM_SEVERITY.CRITICAL);
    expect(alerts[0].resolvedAt).toBeUndefined();

    // Repeat run dedupes instead of creating duplicate alerts
    const second = await reconcileTenantLedger(T2);
    expect(second.ok).toBe(false);
    expect(second.alertAction).toBe("deduped");
    expect(
      await PlatformAlert.countDocuments({
        tenantId: T2,
        alertType: PLATFORM_ALERT_TYPE.LEDGER_RECONCILIATION_MISMATCH,
      }),
    ).toBe(1);

    // Repair store -> next reconcile clears and auto-resolves the alert
    await rebuildLedgerStore(T2);
    const healed = await reconcileTenantLedger(T2);
    expect(healed.ok).toBe(true);
    expect(healed.alertAction).toBe("resolved");
    const resolvedAlert = await PlatformAlert.findOne({ tenantId: T2 }).lean();
    expect(resolvedAlert?.resolvedAt).toBeInstanceOf(Date);
  });

  it("detects missing/drifted journal_lines and sweeps active organizations in runLedgerReconcileJob", async () => {
    await seedPostedActivity(T1);
    const { cashId } = await seedPostedActivity(T2);

    await Organization.create([
      { name: "Clean Org", subdomain: T1, ownerUserId: USER, settings: { ledger: { v2: { reports: true } } } },
      { name: "Drifted Org", subdomain: T2, ownerUserId: USER, settings: { ledger: { v2: { reports: true } } } },
    ]);

    // Corrupt a journal_line directly (e.g. direct mutation bug)
    await JournalLine.updateOne(
      { tenantId: T2, accountId: new mongoose.Types.ObjectId(cashId) },
      { $inc: { creditMinor: 500, netMinor: -500 } },
    );

    const jobSummary = await runLedgerReconcileJob();
    expect(jobSummary.tenantsChecked).toBeGreaterThanOrEqual(2);
    expect(jobSummary.mismatchedTenants).toContain(T2);
    expect(jobSummary.mismatchedTenants).not.toContain(T1);
    expect(jobSummary.alertsRaised).toBeGreaterThanOrEqual(1);
    expect(jobSummary.errors).toEqual([]);

    const t2Alert = await PlatformAlert.findOne({
      tenantId: T2,
      alertType: PLATFORM_ALERT_TYPE.LEDGER_RECONCILIATION_MISMATCH,
    }).lean();
    expect(t2Alert?.severity).toBe(PLATFORM_SEVERITY.CRITICAL);
  });

  it("F16/D13: an unflagged legacy tenant (old journals + one new posting) raises no INV-3 alert until cut over", async () => {
    await applyStartingChart({ tenantId: T3, createdBy: USER, rows: inStartingChart([]) });
    const cash = await getRoleAccount(T3, "cash");
    const rent = await Account.findOne({ tenantId: T3, code: "610310" }).lean<any>();
    await Organization.create({ name: "Legacy Org", subdomain: T3, ownerUserId: USER }); // created before D13: no flag
    // Posted before ACC-10: no journal_lines / ledger_balances.
    await JournalEntry.create({
      tenantId: T3,
      header: { name: "JRN/2025/0001", date: new Date("2026-05-10T06:00:00.000Z"), journalType: "general" },
      voucherType: "journal",
      status: "posted",
      lineIds: [
        { accountId: rent._id, debit: 700, credit: 0 },
        { accountId: cash._id, debit: 0, credit: 700 },
      ],
    });
    await createPostedJournalEntry({
      tenantId: T3, origin: "manual", voucherType: "journal", createdBy: USER,
      header: { journalType: "general", date: new Date("2026-07-10T06:00:00.000Z") },
      lineIds: [{ accountId: rent._id, debit: 50, credit: 0 }, { accountId: cash._id, debit: 0, credit: 50 }],
    }, null, { emitEvent: false });

    expect((await checkLedgerInvariants(T3)).inv3.ok).toBe(false); // the store lacks the old journal by design
    const res = await reconcileTenantLedger(T3);
    expect(res).toMatchObject({ ok: true, ledgerStoreActive: false, alertAction: "none" });
    const job = await runLedgerReconcileJob({ tenantIds: [T3] });
    expect(job.notCutOverTenants).toEqual([T3]);
    expect(job.mismatchedTenants).toEqual([]);
    expect(await PlatformAlert.countDocuments({ tenantId: T3 })).toBe(0);

    // After the cut-over, INV-3 is enforced and holds.
    await cutOverTenantLedger(T3, { apply: true, batchSize: 50 });
    const after = await reconcileTenantLedger(T3);
    expect(after).toMatchObject({ ok: true, ledgerStoreActive: true, alertAction: "none" });
    expect(after.report.inv3).toMatchObject({ ok: true, entryLineCount: 4, lineCount: 4, balanceLineCount: 4 });
  });
});
