/**
 * D13 / F16: per-tenant ledger store cut-over (`Organization.settings.ledger.v2.reports`).
 * DB part runs on the disposable replica set (QA_RUN_DB_TESTS=1); the CLI safety part needs no DB.
 */
import { describe, expect, it, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import Counter from "@/models/shared/Counter";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import Organization from "@/models/admin/Organization";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { getAccountBalances } from "@/lib/accounting/accountBalances";
import { cutOverTenantLedger, isLedgerV2Reports } from "@/lib/accounting/ledgerCutover";
import { DOCUMENT_STATUS, VOUCHER_TYPE } from "@/lib/constants/statuses";
import { assertScriptTarget } from "../../scripts/safety";
import { refuseUnsafeLedgerRebuild } from "../../scripts/accounting/rebuild-ledger";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-d13-legacy";
const T_NO_ORG = "tenant-d13-no-org";
const USER = new mongoose.Types.ObjectId().toString();

async function clean() {
  const tenantId = { $in: [T, T_NO_ORG] };
  await Promise.all([
    Account.deleteMany({ tenantId }),
    Counter.deleteMany({ tenantId }),
    JournalEntry.deleteMany({ tenantId }),
    JournalLine.deleteMany({ tenantId }),
    LedgerBalance.deleteMany({ tenantId }),
    Organization.deleteMany({ subdomain: tenantId }),
  ]);
}

/** A tenant created before D13: an unflagged org, one journal posted before ACC-10 (no ledger rows), one after. */
async function seedLegacyTenant(tenantId: string, withOrg = true) {
  await applyStartingChart({ tenantId, createdBy: USER, rows: inStartingChart([]) });
  const cash = await getRoleAccount(tenantId, "cash");
  const rent = await Account.findOne({ tenantId, code: "610310" }).lean<any>();
  if (withOrg) await Organization.create({ name: "Legacy Org", subdomain: tenantId, ownerUserId: USER });
  await JournalEntry.create({
    tenantId,
    header: { name: "JRN/2025/0001", date: new Date("2026-05-10T06:00:00.000Z"), journalType: "general" },
    voucherType: VOUCHER_TYPE.JOURNAL,
    status: DOCUMENT_STATUS.POSTED,
    lineIds: [
      { accountId: rent._id, debit: 1000.1, credit: 0 },
      { accountId: cash._id, debit: 0, credit: 1000.1 },
    ],
  });
  await createPostedJournalEntry({
    tenantId, origin: "manual", voucherType: "journal", createdBy: USER,
    header: { journalType: "general", date: new Date("2026-07-10T06:00:00.000Z") },
    lineIds: [{ accountId: rent._id, debit: 25.5, credit: 0 }, { accountId: cash._id, debit: 0, credit: 25.5 }],
  }, null, { emitEvent: false });
  return { rentId: String(rent._id), cashId: String(cash._id) };
}

describe.skipIf(!run)("D13: ledger store cut-over", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([Account.init(), JournalEntry.init(), JournalLine.init(), LedgerBalance.init(), Organization.init(), Counter.init()]);
    await clean();
  });
  afterEach(clean);
  afterAll(async () => {
    await clean();
    await mongoose.connection.close();
  });

  it("an unflagged legacy tenant keeps its full history after a new ACC-10 posting (no silent drop)", async () => {
    const { rentId } = await seedLegacyTenant(T);
    expect(await LedgerBalance.countDocuments({ tenantId: T })).toBeGreaterThan(0); // the new posting wrote rows
    expect(await isLedgerV2Reports(T)).toBe(false);

    const report = await getAccountBalances(T, { fiscalYear: "2026-27" });
    expect(report.source).toBe("journal_entries_fallback");
    expect(report.accounts.find((a) => a.id === rentId)).toMatchObject({ debitMinor: 102560, closingMinor: 102560 });
    expect(report.totals).toMatchObject({ debitMinor: 102560, creditMinor: 102560, balanced: true });
  });

  it("dry run writes nothing; apply rebuilds in batches, passes INV-3, flips the flag, and balances agree to the paisa", async () => {
    await seedLegacyTenant(T);
    const before = await getAccountBalances(T, { fiscalYear: "2026-27" });
    const counts = async () => [
      await JournalLine.countDocuments({ tenantId: T }),
      await LedgerBalance.countDocuments({ tenantId: T }),
    ];
    const countsBefore = await counts();

    const dry = await cutOverTenantLedger(T);
    expect(dry).toMatchObject({ dryRun: true, organizationFound: true, flagBefore: false, flagAfter: false, rebuild: null });
    expect(dry.inv3Before).toMatchObject({ ok: false, entryLineCount: 4, lineCount: 2 });
    expect(await counts()).toEqual(countsBefore);
    expect(await isLedgerV2Reports(T)).toBe(false);

    const applied = await cutOverTenantLedger(T, { apply: true, batchSize: 50 });
    expect(applied).toMatchObject({ dryRun: false, flagAfter: true });
    expect(applied.rebuild).toMatchObject({ entriesProcessed: 2, linesWritten: 4 });
    expect(applied.inv3After).toMatchObject({ ok: true, entryLineCount: 4, lineCount: 4, balanceLineCount: 4 });
    expect(await isLedgerV2Reports(T)).toBe(true);

    const after = await getAccountBalances(T, { fiscalYear: "2026-27" });
    expect(after.source).toBe("ledger_balances");
    const pick = (r: typeof before) =>
      r.accounts.map((a) => [a.id, a.openingMinor, a.debitMinor, a.creditMinor, a.closingMinor]);
    expect(pick(after)).toEqual(pick(before));
    expect(after.totals).toEqual(before.totals);

    // Rerun is idempotent.
    const again = await cutOverTenantLedger(T, { apply: true });
    expect(again.inv3After).toMatchObject({ ok: true, lineCount: 4, balanceLineCount: 4 });
  });

  it("apply refuses a tenant with no organisation and writes nothing", async () => {
    await seedLegacyTenant(T_NO_ORG, false);
    const lines = await JournalLine.countDocuments({ tenantId: T_NO_ORG });
    await expect(cutOverTenantLedger(T_NO_ORG, { apply: true })).rejects.toThrow(/No organisation/);
    expect(await JournalLine.countDocuments({ tenantId: T_NO_ORG })).toBe(lines);
  });
});

describe("D13 rebuild-ledger CLI safety", () => {
  it("refuses production clusters and a missing tenant selector", () => {
    for (const host of ["aupulens-erp.uchpvpd.mongodb.net", "aupulens-erp.yliw2l1.mongodb.net"]) {
      expect(refuseUnsafeLedgerRebuild({ MONGODB_URI: `mongodb+srv://u:p@${host}/prod` }, ["--all-tenants", "--apply"]))
        .toMatch(/production cluster/i);
    }
    expect(refuseUnsafeLedgerRebuild({ MONGODB_URI: "mongodb://127.0.0.1:27183/aupulens_test_1" }, [])).toMatch(/--tenant=/);
    expect(refuseUnsafeLedgerRebuild({ MONGODB_URI: "mongodb://127.0.0.1:27183/aupulens_test_1" }, ["--tenant=a"])).toBeNull();
  });

  it("the script target check refuses a missing or wrong --confirm-db", () => {
    const env = { MONGODB_URI: "mongodb://127.0.0.1:27183/aupulens_test_1" };
    expect(() => assertScriptTarget({ devOnly: true }, env, ["--tenant=a"])).toThrow(/--confirm-db=aupulens_test_1/);
    expect(() => assertScriptTarget({ devOnly: true }, env, ["--tenant=a", "--confirm-db=other"])).toThrow(/--confirm-db/);
    expect(() => assertScriptTarget({ devOnly: true }, env, ["--tenant=a", "--confirm-db=aupulens_test_1"])).not.toThrow();
  });
});
