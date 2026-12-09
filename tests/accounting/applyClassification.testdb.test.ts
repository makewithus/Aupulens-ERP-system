/**
 * ACC-07 apply (owner answers Q-A..Q-F, 2026-12-09) on a disposable local replica set. A signup-style workspace (both
 * old charts) with history on both duplicate receivable accounts, legacy equity names, a header account and an account
 * nothing can classify. After apply: no active account without a class, every account in account_id_map, merged
 * accounts retired with every reference (journals, roles, customers, products, settings) re-pointed, every journal entry
 * keeps its line count and totals, INV-1..3 pass on the cut-over tenant, the statements show no INFERRED_CLASS, a rerun
 * changes nothing, and another tenant is untouched.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";

vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import AccountIdMap from "@/models/finance/AccountIdMap";
import AccountingSettings from "@/models/finance/AccountingSettings";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import Counter from "@/models/shared/Counter";
import Organization from "@/models/admin/Organization";
import Customer from "@/models/sales/Customer";
import Product from "@/models/inventory/Product";
import { ensureChartOfAccounts } from "@/lib/accounting/coa-seeder";
import { seedNewChartOfAccounts } from "@/lib/accounting/coa-feature-seeder";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { applyClassification, accountReferencePaths } from "@/lib/accounting/applyClassification";
import { buildStatement } from "@/lib/accounting/statements/engine";
import { loadAllModels } from "../../scripts/accounting/loadAllModels";

const run = process.env.QA_RUN_DB_TESTS === "1";
const USER = new mongoose.Types.ObjectId().toString();
const TO = "t-acc07-ledger"; // D13 cut-over
const TL = "t-acc07-legacy";
const TX = "t-acc07-other";
const TENANTS = [TO, TL, TX];
const NOW = new Date("2026-12-09T12:00:00Z");

async function clean() {
  const q = { tenantId: { $in: TENANTS } };
  await Promise.all([
    Account.deleteMany(q), AccountRole.deleteMany(q), AccountIdMap.deleteMany(q), AccountingSettings.deleteMany(q), JournalEntry.deleteMany(q),
    JournalLine.deleteMany(q), LedgerBalance.deleteMany(q), Counter.deleteMany(q), Customer.deleteMany(q), Product.deleteMany(q),
    Organization.deleteMany({ subdomain: { $in: TENANTS } }),
  ]);
}

async function workspace(T: string, flagged: boolean) {
  await Organization.create({ name: T, subdomain: T, ownerUserId: USER, settings: flagged ? { ledger: { v2: { reports: true } } } : {} });
  await ensureChartOfAccounts(T, USER);
  await seedNewChartOfAccounts(T, USER);
  const ars = await Account.find({ tenantId: T, $or: [{ name: /^accounts receivable$/i }, { accountName: /^accounts receivable$/i }] }).sort({ createdAt: 1 }).lean<any[]>();
  const sales = await Account.findOne({ tenantId: T, code: "4100" }).lean<any>();
  // Legacy equity accounts as ACC-02 stored them (all inferred share_capital), and one account with nothing to infer from.
  const raw = (name: string, extra: Record<string, unknown> = {}) => ({
    _id: new mongoose.Types.ObjectId(), tenantId: T, name, accountName: `${name} (${T})`, code: undefined, isActive: true, createdAt: new Date(), ...extra,
  });
  const eq = ["Dividends Paid", "Distributions", "Opening Balance Offset", "Investments"].map((n) => raw(n, { account_type: "equity", accountClass: "share_capital", classSource: "inferred_type" }));
  const mystery = raw("Mystery");
  await Account.collection.insertMany([...eq, mystery].map(({ code: _c, ...d }) => d));
  return { arSurvivorCandidate: String(ars[0]._id), arOther: String(ars[1]._id), sales: String(sales._id), eq: eq.map((e) => String(e._id)), mystery: String(mystery._id) };
}

describe.skipIf(!run)("ACC-07 apply (DB)", () => {
  const w: Record<string, Awaited<ReturnType<typeof workspace>>> = {};
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await loadAllModels();
    await clean();
    for (const [T, flagged] of [[TO, true], [TL, false], [TX, true]] as const) w[T] = await workspace(T, flagged);
    for (const T of [TO, TL]) {
      const { arSurvivorCandidate, arOther, sales, mystery } = w[T];
      const customer = await Customer.create({ tenantId: T, header: { name: "Zenith" }, accounting_tab: { property_account_receivable_id: arOther }, createdBy: USER });
      // Two invoices on the first AR, one on the other, one on the unclassifiable account (raw: the guard would flag it).
      for (const [ar, amt] of [[arSurvivorCandidate, 1180.5], [arSurvivorCandidate, 200], [arOther, 99.99]] as const) {
        await createPostedJournalEntry({
          tenantId: T, voucherType: "journal", origin: "sales",
          header: { date: new Date("2026-06-10T12:00:00+05:30"), journalType: "sale", ref: "INV" },
          lineIds: [{ accountId: ar, partnerId: customer._id, label: "inv", debit: amt, credit: 0 }, { accountId: sales, label: "sale", debit: 0, credit: amt }],
        });
      }
      await createPostedJournalEntry({
        tenantId: T, voucherType: "journal", origin: "manual",
        header: { date: new Date("2026-06-11T12:00:00+05:30"), journalType: "general", ref: "Mystery" },
        lineIds: [{ accountId: mystery, label: "m", debit: 50, credit: 0 }, { accountId: sales, label: "s", debit: 0, credit: 50 }],
      });
      await AccountRole.updateOne({ tenantId: T, role: "ar_control" }, { $set: { accountId: arOther } }, { upsert: true });
      await AccountingSettings.updateOne({ tenantId: T }, { $set: { "chartOfAccounts.defaultReceivableAccountId": new mongoose.Types.ObjectId(arOther) } }, { upsert: true });
      await Product.collection.insertOne({ tenantId: T, name: "Widget", tab_accounting: { cost_and_revenue: { property_account_income_id: new mongoose.Types.ObjectId(sales) } } });
    }
  }, 180_000);
  afterAll(async () => {
    await clean();
    await mongoose.disconnect();
  });

  it("finds every stored Account reference from the schemas, including journal lines inside the line array", () => {
    const paths = accountReferencePaths().map((p) => `${p.model}:${p.set}`);
    expect(paths).toEqual(expect.arrayContaining([
      "JournalEntry:lineIds.$[x].accountId", "AccountRole:accountId", "Customer:accounting_tab.property_account_receivable_id",
      "AccountingSettings:chartOfAccounts.defaultReceivableAccountId", "Account:parentId",
    ]));
    expect(paths.some((p) => p.startsWith("JournalLine:") || p.startsWith("LedgerBalance:"))).toBe(false);
  });

  it("applies on both D13 paths: classes, groups, merges with references re-pointed, Suspense, checks, idempotent rerun", async () => {
    for (const T of [TO, TL]) {
      const { eq, mystery } = w[T];
      const accountsBefore = await Account.countDocuments({ tenantId: T });
      const r = await applyClassification(T, { now: NOW });

      expect(r.errors).toEqual([]);
      expect(r.summary.unclassed).toBe(0);
      expect(r.entryCheck.changed).toEqual([]);
      expect(r.entryCheck.entries).toBe(4);
      expect(r.invariants.inv1 && r.invariants.inv2).toBe(true);
      if (T === TO) expect(r.ledgerRebuilt && r.invariants.inv3).toBe(true);
      expect(await AccountIdMap.countDocuments({ tenantId: T })).toBe(accountsBefore);

      // Merges: the retired receivable has no references left anywhere and is archived.
      const merged = await AccountIdMap.find({ tenantId: T, action: "merge" }).lean<any[]>();
      expect(merged.length).toBeGreaterThan(0);
      const arMap = merged.find((m) => /accounts receivable/i.test(m.oldName ?? ""))!;
      const loser = String(arMap.oldAccountId);
      const survivor = String(arMap.newAccountId);
      expect(survivor).toBe(w[T].arSurvivorCandidate); // most posted lines (Q-D)
      expect(await JournalEntry.countDocuments({ tenantId: T, "lineIds.accountId": new mongoose.Types.ObjectId(loser) })).toBe(0);
      expect(await JournalEntry.countDocuments({ tenantId: T, "lineIds.accountId": new mongoose.Types.ObjectId(survivor) })).toBe(3);
      expect(String((await AccountRole.findOne({ tenantId: T, role: "ar_control" }).lean<any>()).accountId)).toBe(survivor);
      expect(String((await Customer.findOne({ tenantId: T }).lean<any>()).accounting_tab.property_account_receivable_id)).toBe(survivor);
      expect(String((await AccountingSettings.findOne({ tenantId: T }).lean<any>()).chartOfAccounts.defaultReceivableAccountId)).toBe(survivor);
      expect(await Account.findById(loser).lean<any>()).toMatchObject({ isActive: false, status: "archived" });
      if (T === TO) expect(await JournalLine.countDocuments({ tenantId: T, accountId: new mongoose.Types.ObjectId(loser) })).toBe(0);

      // Q-C names; Investments left for a person (keeps its stored class); Q-B headers become groups.
      // The class of the account each one now lives in (itself, or the seeded duplicate it merged into).
      const cls = async (id: string) => {
        const m = await AccountIdMap.findOne({ tenantId: T, oldAccountId: new mongoose.Types.ObjectId(id) }).lean<any>();
        return (await Account.findById(m.newAccountId).lean<any>()) as any;
      };
      expect(await cls(eq[0])).toMatchObject({ accountClass: "dividend", classSource: "explicit" });
      expect(await cls(eq[1])).toMatchObject({ accountClass: "drawings", classSource: "explicit" });
      expect(await cls(eq[2])).toMatchObject({ accountClass: "opening_difference", classSource: "explicit" });
      const inv = await AccountIdMap.findOne({ tenantId: T, oldAccountId: new mongoose.Types.ObjectId(eq[3]) }).lean<any>();
      if (inv.action === "review") {
        expect(await cls(eq[3])).toMatchObject({ accountClass: "share_capital", classSource: "inferred_type" });
        expect(r.review.find((x) => x.accountId === eq[3])!.flags.join()).toMatch(/investment/);
      } else expect(inv.action).toBe("merge"); // a seeded "Investments" account of the same class exists
      expect(await Account.findOne({ tenantId: T, code: "1000" }).lean<any>()).toMatchObject({ accountClass: "group", isPosting: false });

      // Unclassifiable → Suspense 999910, alert raised, lines moved.
      expect(r.alerts.join()).toMatch(/Mystery.*Suspense 999910/);
      const suspense = await AccountIdMap.findOne({ tenantId: T, oldAccountId: new mongoose.Types.ObjectId(mystery) }).lean<any>();
      expect(suspense.action).toBe("suspense");
      expect(await JournalEntry.countDocuments({ tenantId: T, "lineIds.accountId": suspense.newAccountId })).toBe(1);

      // Statements: no INFERRED_CLASS / UNMAPPED_ACCOUNT left.
      const tb = await buildStatement({ tenantId: T, type: "tb", from: "2026-04-01", to: "2027-03-31" });
      expect(tb.validations.map((v: any) => v.code)).not.toContain("INFERRED_CLASS");
      expect(tb.validations.map((v: any) => v.code)).not.toContain("UNMAPPED_ACCOUNT");

      // Rerun: nothing more to merge, nothing changes.
      const again = await applyClassification(T, { now: NOW });
      expect(again.summary).toMatchObject({ merge: 0, suspense: 0, classified: 0, unclassed: 0 });
      expect(again.entryCheck.changed).toEqual([]);
      // Every account maps once, the Suspense account the first run created included.
      expect(await AccountIdMap.countDocuments({ tenantId: T })).toBe(await Account.countDocuments({ tenantId: T }));
    }
  }, 240_000);

  it("leaves another tenant untouched", async () => {
    expect(await AccountIdMap.countDocuments({ tenantId: TX })).toBe(0);
    expect(await Account.countDocuments({ tenantId: TX, status: "archived" })).toBe(0);
    expect(await Account.countDocuments({ tenantId: TX, classSource: "explicit", accountClass: "dividend" })).toBe(0);
  });
});
