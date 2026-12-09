/**
 * COA-09 (PRD §67.5 flow 2; owner decisions D16.11–D16.12): "Adjust balance" through the route.
 * Preview drafts the journal (current balance, change, deterministic counter suggestion, statement effect, approval)
 * without writing; confirm posts it, or saves it for approval when a rule applies (threshold, equity, tax, locked
 * period). A tagged adjustment needing approval never posts before another user approves it. Control accounts per
 * party only; inventory and fixed assets refused with a link; closed year refused; both D13 paths; tenant isolation.
 * DB: disposable local replica set only.
 */
import { describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import AccountRole from "@/models/finance/AccountRole";
import AccountingSettings from "@/models/finance/AccountingSettings";
import Counter from "@/models/shared/Counter";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import LedgerBalance from "@/models/finance/LedgerBalance";
import Organization from "@/models/admin/Organization";
import FiscalYearClose from "@/models/finance/FiscalYearClose";
import TransactionLock from "@/models/finance/TransactionLock";
import ActivityLog from "@/models/admin/ActivityLog";
import Customer from "@/models/sales/Customer";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { checkLedgerInvariants } from "@/lib/accounting/invariants";
import { getAccountBalances } from "@/lib/accounting/accountBalances";
import { buildStatement } from "@/lib/accounting/statements/engine";
import { createPostedJournalEntry, updateJournalEntry } from "@/lib/accounting/posting";
import { POST as adjustPOST } from "@/app/api/finance/accounts/[id]/adjust/route";
import { PATCH as journalPATCH } from "@/app/api/finance/journal-entries/[id]/route";
import { makeRequest } from "./_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const TO = "t-coa09-ledger"; // cut over (D13)
const TL = "t-coa09-legacy"; // posted journals
const TX = "t-coa09-other";
const TENANTS = [TO, TL, TX];
const MAKER = new mongoose.Types.ObjectId().toString();
const CHECKER = new mongoose.Types.ObjectId().toString();
const R = (rupees: number) => Math.round(rupees * 100);

const as = (T: string, user = MAKER) => vi.mocked(auth).mockResolvedValue({ user: { id: user, tenantId: T, role: "finance", name: "U", email: "u@example.test" } } as any);
const adjust = async (T: string, accountId: string, body: Record<string, unknown>) => {
  as(T);
  const res = await adjustPOST(
    makeRequest("http://x/api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    { params: Promise.resolve({ id: accountId }) },
  );
  return { status: res.status, body: await res.json() };
};
const patchJournal = async (T: string, user: string, id: string, body: Record<string, unknown>) => {
  as(T, user);
  const res = await journalPATCH(
    makeRequest("http://x/api", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    { params: Promise.resolve({ id }) },
  );
  return { status: res.status, body: await res.json() };
};

async function clean() {
  const q = { tenantId: { $in: TENANTS } };
  await Promise.all([
    Account.deleteMany(q), AccountRole.deleteMany(q), AccountingSettings.deleteMany(q), Counter.deleteMany(q), JournalEntry.deleteMany(q),
    JournalLine.deleteMany(q), LedgerBalance.deleteMany(q), FiscalYearClose.deleteMany(q), TransactionLock.deleteMany(q), ActivityLog.deleteMany(q),
    Customer.deleteMany(q), Organization.deleteMany({ subdomain: { $in: TENANTS } }),
  ]);
}

async function setup(T: string, flagged: boolean) {
  await Organization.create({ name: T, subdomain: T, ownerUserId: MAKER, settings: flagged ? { ledger: { v2: { reports: true } } } : {} });
  await applyStartingChart({ tenantId: T, createdBy: MAKER, rows: inStartingChart(["ind-as"]) });
  await Account.create({ tenantId: T, code: "114110", accountCode: "114110", name: "Stock in trade", accountName: "Stock in trade", accountClass: "inventory", isPosting: true, isActive: true });
  const accts = await Account.find({ tenantId: T }).sort({ code: 1 }).lean<any[]>();
  const code = Object.fromEntries(accts.map((x) => [x.code, String(x._id)])) as Record<string, string>;
  const cls = (c: string) => String(accts.find((x) => x.accountClass === c)!._id);
  const customer = String((await Customer.create({ tenantId: T, header: { name: "Zenith Labs", is_company: true }, createdBy: MAKER }))._id);
  // Cash ₹1,000 from capital; an invoice of ₹500 to Zenith.
  await createPostedJournalEntry({
    tenantId: T, voucherType: "journal", origin: "manual",
    header: { date: new Date("2026-05-02T12:00:00+05:30"), journalType: "general", ref: "Capital in" },
    lineIds: [{ accountId: code["110110"], label: "cash", debit: 1000, credit: 0 }, { accountId: cls("share_capital"), label: "capital", debit: 0, credit: 1000 }],
  });
  await createPostedJournalEntry({
    tenantId: T, voucherType: "journal", origin: "sales",
    header: { date: new Date("2026-05-03T12:00:00+05:30"), journalType: "sale", ref: "INV-1" },
    lineIds: [{ accountId: code["112110"], partnerId: customer, label: "INV-1", debit: 500, credit: 0 }, { accountId: cls("revenue"), label: "sale", debit: 0, credit: 500 }],
  });
  return { code, cls, customer };
}

describe.skipIf(!run)("COA-09 adjust balance (DB)", () => {
  const t: Record<string, Awaited<ReturnType<typeof setup>>> = {};
  beforeAll(async () => {
    await connectDB();
    await clean();
    t[TO] = await setup(TO, true);
    t[TL] = await setup(TL, false);
    t[TX] = await setup(TX, true);
  }, 120_000);
  afterAll(async () => {
    await clean();
    await mongoose.disconnect();
  });

  it("cash shortage under the threshold: preview writes nothing, suggests other expenses, posts on both D13 paths", async () => {
    for (const T of [TO, TL]) {
      const { code } = t[T];
      await AccountingSettings.updateOne({ tenantId: T }, { $set: { "journals.adjustBalanceApprovalMinor": R(10_000) } }, { upsert: true });
      const before = await JournalEntry.countDocuments({ tenantId: T });
      const preview = await adjust(T, code["110110"], { preview: true, targetMinor: R(800), reason: "Cash count short", date: "2026-06-30" });
      expect(preview.status).toBe(200);
      expect(preview.body).toMatchObject({ currentMinor: R(1000), deltaMinor: -R(200), targetMinor: R(800), profitMinor: -R(200), approval: { required: false }, issues: [] });
      expect(preview.body.counter.code).toBe("610520"); // Other expenses (default_expense role)
      expect(preview.body.suggestions.map((s: any) => s.code)).toEqual(["610520", "999910"]);
      expect(preview.body.lineIds).toBeUndefined();
      expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(before);

      const done = await adjust(T, code["110110"], { targetMinor: R(800), reason: "Cash count short", date: "2026-06-30" });
      expect(done.status).toBe(201);
      expect(done.body).toMatchObject({ status: "posted", approvalRequired: false, deltaMinor: -R(200) });
      const je = await JournalEntry.findById(done.body.journalId).lean<any>();
      expect(je.header.ref).toBe("Adjustment: Cash count short");
      expect(je.guard.status).toBe("clear");
      const bal = await getAccountBalances(T, { to: "2026-06-30" });
      expect(bal.accounts.find((a) => a.id === code["110110"])!.closingMinor).toBe(R(800));
      const pl = await buildStatement({ tenantId: T, type: "pl", from: "2026-04-01", to: "2026-06-30" });
      expect(pl.rows.find((r) => r.id === "pl.profit_for_the_period")?.cells[0].amountMinor).toBe(R(300)); // sale 500 − shortage 200
      const inv = await checkLedgerInvariants(T);
      expect(inv.inv1.ok && inv.inv2.ok).toBe(true);
      if (T === TO) expect(inv.inv3.ok).toBe(true);
      expect(await ActivityLog.countDocuments({ tenantId: T, activity: "balance_adjusted" })).toBe(1);
    }
  }, 120_000);

  it("approval: default threshold 0, equity and tax, locked period; the draft posts only after another user approves", async () => {
    const T = TO;
    const { code, cls } = t[T];
    await AccountingSettings.updateOne({ tenantId: T }, { $set: { "journals.adjustBalanceApprovalMinor": 0 } });
    const small = await adjust(T, code["110110"], { preview: true, deltaMinor: R(1), reason: "Found ₹1", date: "2026-06-30" });
    expect(small.body.approval.required).toBe(true);
    expect(small.body.counter.code).not.toBe("610520"); // an increase goes to other income

    await AccountingSettings.updateOne({ tenantId: T }, { $set: { "journals.adjustBalanceApprovalMinor": R(10_000) } });
    const equity = await adjust(T, cls("share_capital"), { preview: true, deltaMinor: -R(10), reason: "Capital fix", date: "2026-06-30" });
    expect(equity.body.approval.reasons.join(" ")).toMatch(/equity/);
    const tax = await adjust(T, code["211210"], { preview: true, deltaMinor: -R(10), reason: "GST fix", date: "2026-06-30" });
    expect(tax.body.approval.reasons.join(" ")).toMatch(/tax/);
    await TransactionLock.create({ tenantId: T, module: "accountant", lockedUpToDate: new Date("2026-06-30T23:59:59+05:30"), isLocked: true });
    const locked = await adjust(T, code["110110"], { preview: true, deltaMinor: -R(10), reason: "Late count", date: "2026-06-15" });
    expect(locked.body.approval.reasons.join(" ")).toMatch(/locked/);
    await TransactionLock.deleteMany({ tenantId: T });

    // The equity adjustment is saved for approval and cannot be quick-posted, nor approved by its maker.
    const saved = await adjust(T, cls("share_capital"), { deltaMinor: -R(10), reason: "Capital fix", date: "2026-06-30" });
    expect(saved.status).toBe(201);
    expect(saved.body).toMatchObject({ status: "draft", approvalRequired: true });
    const id = saved.body.journalId;
    expect((await patchJournal(T, CHECKER, id, { status: "posted" })).status).toBe(409);
    const { header } = await JournalEntry.findById(id).lean<any>();
    await patchJournal(T, MAKER, id, { approvalRequired: false, header: { ...header, ref: "plain" } }); // the tag and the requirement stick
    expect(await JournalEntry.findById(id).lean<any>()).toMatchObject({ approvalRequired: true, header: { ref: "Adjustment: Capital fix" } });
    expect((await patchJournal(T, MAKER, id, { status: "posted" })).status).toBe(409);
    await expect(updateJournalEntry(T, id, { status: "posted", voucherStatus: "posted" })).rejects.toThrow(/APPROVAL_REQUIRED/);
    expect((await patchJournal(T, MAKER, id, { voucherStatus: "validated" })).status).toBe(200);
    expect((await patchJournal(T, MAKER, id, { voucherStatus: "approved" })).status).toBe(403);
    expect((await patchJournal(T, CHECKER, id, { voucherStatus: "approved" })).status).toBe(200);
    const posted = await patchJournal(T, CHECKER, id, { voucherStatus: "posted" });
    expect(posted.status).toBe(200);
    expect(posted.body.status).toBe("posted");
    expect(await JournalLine.countDocuments({ tenantId: T, journalId: new mongoose.Types.ObjectId(id) })).toBe(2);
  });

  it("control accounts per party only; the line carries the party and passes the guard as a tagged adjustment", async () => {
    const T = TL;
    const { code, customer } = t[T];
    const total = await adjust(T, code["112110"], { preview: true, targetMinor: 0, reason: "Write off" });
    expect(total).toMatchObject({ status: 422, body: { code: "PARTY_REQUIRED", partyType: "customer" } });
    const plan = await adjust(T, code["112110"], { preview: true, partyId: customer, targetMinor: R(450), reason: "Short payment written off", date: "2026-06-30" });
    expect(plan.body).toMatchObject({ currentMinor: R(500), deltaMinor: -R(50), party: { id: customer, name: "Zenith Labs" } });
    await AccountingSettings.updateOne({ tenantId: T }, { $set: { "journals.adjustBalanceApprovalMinor": R(10_000) } });
    const done = await adjust(T, code["112110"], { partyId: customer, targetMinor: R(450), reason: "Short payment written off", date: "2026-06-30" });
    expect(done.status).toBe(201);
    const je = await JournalEntry.findById(done.body.journalId).lean<any>();
    expect(String(je.lineIds.find((l: any) => String(l.accountId) === code["112110"]).partnerId)).toBe(customer);
    expect(je.guard.rules).not.toContain("H-05");
    expect(je.guard.rules).not.toContain("H-06");
  });

  it("refuses inventory and fixed assets with a link, a closed year, bad input and other tenants' accounts", async () => {
    const T = TO;
    const { cls, code } = t[T];
    const inv = await adjust(T, cls("inventory"), { preview: true, deltaMinor: R(5), reason: "x" });
    expect(inv).toMatchObject({ status: 422, body: { code: "USE_OWN_SERVICE", link: { href: "/inventory/stock" } } });
    const ppe = await adjust(T, cls("ppe"), { preview: true, deltaMinor: R(5), reason: "x" });
    expect(ppe.body.link.href).toBe("/finance/assets");
    expect((await adjust(T, code["110110"], { preview: true, targetMinor: 1, deltaMinor: 1, reason: "x" })).status).toBe(400);
    const noReason = await adjust(T, code["110110"], { deltaMinor: R(5) });
    expect(noReason).toMatchObject({ status: 422, body: { code: "ADJUST_NOT_READY" } });
    expect(noReason.body.issues.map((i: any) => i.code)).toContain("REASON_REQUIRED");

    await FiscalYearClose.create({ tenantId: T, fiscalYear: "2025-26", status: "closed", closedAt: new Date(), closingJournalId: new mongoose.Types.ObjectId() });
    const closed = await adjust(T, code["110110"], { preview: true, deltaMinor: R(5), reason: "late", date: "2026-03-15" });
    expect(closed.body.issues.map((i: any) => i.code)).toContain("FISCAL_YEAR_CLOSED");
    await FiscalYearClose.deleteMany({ tenantId: T });

    expect((await adjust(T, t[TX].code["110110"], { preview: true, deltaMinor: R(5), reason: "x" })).status).toBe(404);
    const foreignCounter = await adjust(T, code["110110"], { preview: true, deltaMinor: R(5), reason: "x", counterAccountId: t[TX].code["610520"] });
    expect(foreignCounter.body.issues.map((i: any) => i.code)).toContain("COUNTER_NOT_FOUND");
    vi.mocked(auth).mockResolvedValue(null as any);
    const res = await adjustPOST(makeRequest("http://x/api", { method: "POST", body: "{}" }), { params: Promise.resolve({ id: code["110110"] }) });
    expect(res.status).toBe(401);
  });
});
