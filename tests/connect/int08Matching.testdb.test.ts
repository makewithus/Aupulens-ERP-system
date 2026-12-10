/**
 * INT-08 matching and reconciliation (D22) on a real disposable MongoDB replica set.
 *  - AC-INT-08a / F26: one ₹1,18,000 Razorpay payment from a known payer (key 3) settles INV-A ₹40,000 + INV-B ₹78,000:
 *    one journal, Trade receivables credited per invoice, both invoices paid, and AR ageing equals the AR control account.
 *  - key 2 (external_ids order → invoice), ambiguous payer → customer advances + integration_exception alert,
 *    reversal takes the receipt back off the invoices.
 *  - AC-INT-08b: a payment whose webhook never arrived is named by the provider-vs-ledger check (mocked provider API).
 *  - payout closure and bank arrival stored in recon_runs; GET /api/integrations/recon.
 * Razorpay is never called (fetch mocked). Skipped unless QA_RUN_DB_TESTS=1.
 */
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

process.env.ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");
delete process.env.CONNECT_RAW_BODY_BLOB_SAS_URL;
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));
const authMock = vi.hoisted(() => vi.fn());
vi.mock("@/auth", () => ({ auth: authMock }));

import connectDB from "@/lib/db";
import Connection from "@/models/shared/Connection";
import CanonicalEvent from "@/models/shared/CanonicalEvent";
import ExternalId from "@/models/shared/ExternalId";
import ReconRun from "@/models/shared/ReconRun";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import Organization from "@/models/admin/Organization";
import Customer from "@/models/sales/Customer";
import PlatformAlert from "@/models/platform/PlatformAlert";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { findRoleAccount } from "@/lib/accounting/accountRoles";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { storeCredentials } from "@/lib/integrations/connectionService";
import { ageOpenItems } from "@/lib/analytics/metrics/ageing";
import { postCanonicalEvents, reverseCanonicalEvents } from "@/lib/connect/postEvents";
import { checkBankArrival, checkPayoutClosure, checkProviderVsLedger } from "@/lib/connect/recon";
import type { CanonicalEvent as Canonical } from "@/lib/connect/canonical";
import { GET as reconGET } from "@/app/api/integrations/recon/route";
import { NextRequest } from "next/server";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-int08";
const USER = new mongoose.Types.ObjectId();
let acc: Record<string, mongoose.Types.ObjectId>;
let conn: { _id: mongoose.Types.ObjectId; tenantId: string; mode: "live"; cutoverAt: null; settings: Record<string, unknown> };
let ar: mongoose.Types.ObjectId;

const DAY = "2025-12-10";
const OTHER_DAY = "2025-12-05T05:00:00.000Z"; // the matching cases stay out of the reconciled day
const at = (h: number) => new Date(Date.UTC(2025, 11, 10, h - 5, 30)).toISOString(); // h:00 IST on DAY (h ≥ 6)
const ev = (type: Canonical["type"], objectId: string, amountMinor: number, fields: Canonical["fields"] = {}, occurredAt = OTHER_DAY): Canonical => ({
  type, tenantId: T, entityId: T, connectionId: String(conn._id), source: { provider: "razorpay", objectType: type.split(".")[0], objectId, eventId: null }, occurredAt, amountMinor, currency: "INR", fields,
});
const post = (e: Canonical) => postCanonicalEvents({ rawEventId: new mongoose.Types.ObjectId(), conn, events: [e] });
const lines = (j: any) => j.lineIds.map((l: any) => [String(l.accountId), l.debit, l.credit, l.sourceDocument ?? null]);
async function balanceMinor(accountId: unknown) {
  const js = await JournalEntry.find({ tenantId: T, status: "posted", "lineIds.accountId": accountId }).lean<any[]>();
  return js.flatMap((j) => j.lineIds).filter((l) => String(l.accountId) === String(accountId)).reduce((s, l) => s + Math.round(l.debit * 100) - Math.round(l.credit * 100), 0);
}
async function customer(name: string, extra: Record<string, unknown>) {
  return (await Customer.create({ tenantId: T, header: { name }, createdBy: USER, ...extra }))._id as mongoose.Types.ObjectId;
}
/** A saved invoice posted to Trade receivables, as the sales kernel does (Dr AR / Cr revenue). */
async function invoice(number: string, customerId: unknown, rupees: number) {
  const inv = await SalesInvoice.create({ tenantId: T, number, customerId, status: "saved", taxableAmount: rupees, totalAmount: rupees, dueDate: new Date("2099-12-31") });
  await createPostedJournalEntry({ tenantId: T, voucherType: "journal", origin: "sales", header: { date: new Date("2025-12-01"), journalType: "sale", ref: number },
    lineIds: [{ accountId: ar, label: number, debit: rupees, credit: 0, partnerId: customerId, sourceDocument: number, sourceId: inv._id }, { accountId: acc.revenue, label: number, debit: 0, credit: rupees }] } as any);
  return inv._id as mongoose.Types.ObjectId;
}

describe.skipIf(!run)("INT-08 matching and reconciliation", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([Connection.init(), CanonicalEvent.init(), ExternalId.init(), ReconRun.init(), JournalEntry.init(), SalesInvoice.init()]);
    await Organization.create({ name: T, subdomain: T, ownerUserId: USER });
    await applyStartingChart({ tenantId: T, createdBy: String(USER), rows: inStartingChart(["ind-as"]) });
    const mk = async (code: string, name: string, accountClass: string) => (await Account.create({ tenantId: T, code, accountCode: code, name, accountName: name, accountClass, isPosting: true, isActive: true }))._id;
    acc = {
      clearing: await mk("112901", "Razorpay clearing", "bank"), fee: await mk("619901", "Payment gateway charges", "other_expense"),
      transit: await mk("112903", "Cash in transit, Razorpay", "bank"), hdfc: await mk("110291", "HDFC current account", "bank"),
      revenue: (await findRoleAccount(T, "default_revenue"))!._id,
    };
    ar = (await findRoleAccount(T, "ar_control"))!._id;
    const c = await Connection.create({
      tenantId: T, entityId: T, connectorId: "razorpay", connectorVersion: "1.1.0", name: "Razorpay", mode: "live", webhookToken: crypto.randomBytes(24).toString("hex"), createdBy: USER,
      settings: { clearingAccountId: acc.clearing, feeAccountId: acc.fee, inTransitAccountId: acc.transit, bankAccountId: acc.hdfc },
    });
    await storeCredentials(c, { keyId: "rzp_test_08", keySecret: "s08", webhookSecret: "wh" });
    await c.save();
    conn = { _id: c._id, tenantId: T, mode: "live", cutoverAt: null, settings: c.settings as any };
    authMock.mockResolvedValue({ user: { tenantId: T, id: String(USER), role: "admin" } });
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await mongoose.connection.dropDatabase();
  });

  it("AC-INT-08a / F26: ₹1,18,000 from a known payer settles ₹40,000 + ₹78,000, and AR ageing equals the AR control account", async () => {
    const acme = await customer("Acme", { contact_details: { email: "Accounts@Acme.in", phone: "9876543210" } });
    const a = await invoice("INV-A", acme, 40000);
    const b = await invoice("INV-B", acme, 78000);
    await invoice("INV-C", acme, 90000); // a third open invoice that must not be touched
    expect((await ageOpenItems(T, "ar")).totalMinor).toBe(await balanceMinor(ar));

    const out = await post(ev("payment.captured", "pay_08A", 11_800_000, { invoiceRef: null, orderId: null, invoiceId: null, payerEmail: "accounts@acme.in", payerPhone: "+919876543210", payerGstin: null }));
    expect(out.status).toBe("posted");
    const js = await JournalEntry.find({ tenantId: T, providerObjectId: "pay_08A" }).lean<any[]>();
    expect(js).toHaveLength(1); // no second journal
    expect(lines(js[0])).toEqual([[String(acc.clearing), 118000, 0, null], [String(ar), 0, 40000, "INV-A"], [String(ar), 0, 78000, "INV-B"]]);
    expect(js[0].lineIds.slice(1).every((l: any) => String(l.partnerId) === String(acme))).toBe(true);

    const [ia, ib] = await Promise.all([SalesInvoice.findById(a).lean<any>(), SalesInvoice.findById(b).lean<any>()]);
    expect([ia.status, ib.status]).toEqual(["paid", "paid"]);
    expect(ia.payments.map((p: any) => p.amount)).toEqual([40000]);
    expect(ib.payments.map((p: any) => p.amount)).toEqual([78000]);
    expect(String(ia.payments[0].paymentId)).toBe(out.canonicalIds[0]);
    expect((await ageOpenItems(T, "ar")).totalMinor).toBe(9_000_000);
    expect(await balanceMinor(ar)).toBe(9_000_000); // F26 closed: ageing = GL

    // The person's undo takes the receipt off both invoices again.
    expect((await reverseCanonicalEvents(T, { ids: out.canonicalIds })).reversed).toHaveLength(1);
    expect((await SalesInvoice.findById(a).lean<any>()).payments).toHaveLength(0);
    expect((await ageOpenItems(T, "ar")).totalMinor).toBe(await balanceMinor(ar));
  });

  it("key 2: external_ids maps the provider order to an invoice", async () => {
    const zen = await customer("Zen", {});
    const z = await invoice("INV-Z", zen, 5000);
    await ExternalId.create({ tenantId: T, connectionId: conn._id, objectType: "order", externalId: "order_Z", model: "SalesInvoice", recordId: z });
    await post(ev("payment.captured", "pay_08Z", 300_000, { orderId: "order_Z" }));
    const j = await JournalEntry.findOne({ tenantId: T, providerObjectId: "pay_08Z" }).lean<any>();
    expect(lines(j)).toEqual([[String(acc.clearing), 3000, 0, null], [String(ar), 0, 3000, "INV-Z"]]);
    expect((await SalesInvoice.findById(z).lean<any>()).status).toBe("partially_paid");
  });

  it("an ambiguous known payer goes to customer advances of that payer with an integration_exception alert", async () => {
    const two = await customer("Twin", { gstin: "29ABCDE1234F1Z5" });
    await invoice("INV-T1", two, 500);
    await invoice("INV-T2", two, 500);
    const out = await post(ev("payment.captured", "pay_08T", 50_000, { payerGstin: "29abcde1234f1z5" }));
    const j = await JournalEntry.findOne({ tenantId: T, providerObjectId: "pay_08T" }).lean<any>();
    const adv = (await findRoleAccount(T, "customer_advance"))!._id;
    expect(lines(j)).toEqual([[String(acc.clearing), 500, 0, null], [String(adv), 0, 500, null]]);
    expect(String(j.lineIds[1].partnerId)).toBe(String(two));
    expect(await SalesInvoice.countDocuments({ tenantId: T, customerId: two, "payments.0": { $exists: true } })).toBe(0);
    const alert = await PlatformAlert.findOne({ alertType: "integration_exception", "metadata.canonicalEventId": out.canonicalIds[0] }).lean<any>();
    expect(alert?.message).toContain("more than one set");
  });

  it("AC-INT-08b: the provider-vs-ledger check names a payment whose webhook was removed; payout closure and bank arrival are stored", async () => {
    // Delivered and posted: pay_D1 (₹1,000) and its settlement; pay_D2 (₹500) exists at Razorpay but its webhook never came.
    await post(ev("payment.captured", "pay_D1", 100_000, {}, at(9)));
    const fee = { ...ev("fee.charged", "pay_D1", 2_360, { taxMinor: 360, paymentId: "pay_D1", settlementId: "setl_D", utr: "UTRD1" }), source: { provider: "razorpay", objectType: "payment", objectId: "pay_D1", eventId: null } };
    await post(fee);
    await post({ ...ev("payout.paid", "setl_D", 97_640, { utr: "UTRD1" }, at(20)), source: { provider: "razorpay", objectType: "settlement", objectId: "setl_D", eventId: null } });

    const payItem = (id: string, amount: number, hour: number) => ({ id, entity: "payment", amount, currency: "INR", status: "captured", created_at: Math.floor(Date.parse(at(hour)) / 1000) });
    const f = vi.fn(async (url: string) => {
      const items = url.includes("/payments?") ? [payItem("pay_D1", 100_000, 9), payItem("pay_D2", 50_000, 11)]
        : url.includes("/settlements?") ? [{ id: "setl_D", entity: "settlement", amount: 97_640, currency: "INR", status: "processed", utr: "UTRD1", created_at: Math.floor(Date.parse(at(20)) / 1000) }]
        : url.includes("settlements/recon/combined") ? [{ entity_id: "pay_D1", type: "payment", amount: 100_000, fee: 2_360, tax: 360, settlement_id: "setl_D", settlement_utr: "UTRD1", settled_at: Math.floor(Date.parse(at(20)) / 1000) }]
        : [];
      return new Response(JSON.stringify({ items }), { status: 200 });
    });
    vi.stubGlobal("fetch", f);
    const run1 = await checkProviderVsLedger(T, String(conn._id), DAY, new Date("2025-12-11T00:00:00Z"));
    expect(run1.status).toBe("fail");
    expect(run1.diffs).toEqual([expect.objectContaining({ objectId: "pay_D2", type: "payment.captured", providerMinor: 50_000, canonicalMinor: null, ledgerMinor: 0 })]);
    expect(run1.totals).toEqual(expect.arrayContaining([expect.objectContaining({ type: "payment.captured", currency: "INR", providerMinor: 150_000, canonicalMinor: 100_000, ledgerMinor: 100_000 })]));
    expect(String((f.mock.calls[0] as any)[0])).toMatch(/payments\?count=100&skip=0&from=\d+&to=\d+/);
    expect(await PlatformAlert.countDocuments({ alertType: "integration_exception", "metadata.check": "provider_vs_ledger", resolvedAt: { $exists: false } })).toBe(1);

    // The missed payment arrives (gap fill / replay); the same check now passes and resolves the alert.
    await post(ev("payment.captured", "pay_D2", 50_000, {}, at(11)));
    expect((await checkProviderVsLedger(T, String(conn._id), DAY)).status).toBe("pass");
    expect(await PlatformAlert.countDocuments({ alertType: "integration_exception", "metadata.check": "provider_vs_ledger", resolvedAt: { $exists: false } })).toBe(0);

    const payout = (await CanonicalEvent.findOne({ tenantId: T, type: "payout.paid", "source.objectId": "setl_D" }).lean<any>())!;
    const closure = await checkPayoutClosure(T, payout);
    expect(closure).toMatchObject({ status: "pass", expectedMinor: 97_640, matchedMinor: 97_640, residualMinor: 0 });
    expect((await checkBankArrival(T, payout, new Date("2025-12-12T00:00:00Z"))).status).toBe("open");
    expect((await checkBankArrival(T, payout, new Date("2025-12-17T00:00:00Z"))).status).toBe("fail"); // 4 business days
    const bankConn = { _id: new mongoose.Types.ObjectId(), tenantId: T, mode: "live" as const, cutoverAt: null, settings: {} };
    await postCanonicalEvents({ rawEventId: new mongoose.Types.ObjectId(), conn: bankConn, events: [{ ...ev("bank.line", "hdfc-D", 97_640, { utr: "UTRD1" }, at(22)), connectionId: String(bankConn._id), source: { provider: "hdfc_statement", objectType: "bank_line", objectId: "hdfc-D", eventId: null } }] });
    expect(await checkBankArrival(T, payout)).toMatchObject({ status: "pass", bankLineId: "hdfc-D" });

    const res = await reconGET(new NextRequest(`http://x/api/integrations/recon?connectionId=${String(conn._id)}&status=pass`));
    const body = await res.json();
    expect(body.data.map((r: any) => r.check).sort()).toEqual(["bank_arrival", "payout_closure", "provider_vs_ledger"]);
    expect((await reconGET(new NextRequest("http://x/api/integrations/recon?status=nope"))).status).toBe(400);
  });
});
