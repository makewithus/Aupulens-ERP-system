/**
 * §61.14 COR-18 for sales invoices, plus the COR history repair. Real routes on the disposable replica set; only auth
 * and the AI event emitter are mocked. The rate 83.337 is chosen so that every converted part rounds.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { randomUUID } from "node:crypto";

let T = "";
const USER = new mongoose.Types.ObjectId().toString();
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: { id: USER, tenantId: T, role: "admin", name: "FX" } })) }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Account from "@/models/finance/Account";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import Customer from "@/models/sales/Customer";
import EInvoice from "@/models/sales/EInvoice";
import Payment from "@/models/sales/Payment";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { checkExtendedInvariants, checkLedgerInvariants } from "@/lib/accounting/invariants";
import { auditAndRepairCorHistory } from "@/lib/accounting/repairCorHistory";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { ageOpenItems } from "@/lib/analytics/metrics/ageing";
import { hasRegisteredEwayBill } from "@/lib/einvoice/irn";
import { matchPayment } from "@/lib/connect/matching";
import { GET as gstReport } from "@/app/api/finance/reports/gst/route";
import { POST as createInvoiceRoute } from "@/app/api/sales/invoices/route";
import { PATCH as patchInvoiceRoute } from "@/app/api/sales/invoices/[id]/route";
import { POST as createPaymentRoute } from "@/app/api/sales/payments/route";
import { PATCH as patchPaymentRoute } from "@/app/api/sales/payments/[id]/route";
import { refuseUnsafeCorRepairRun } from "@/scripts/accounting/repair-cor-history";
import { makeRequest } from "./_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const RATE = 83.337;
const r2 = (n: number) => Number(n.toFixed(2)) + 0; // + 0: no negative zero
let customer = "";
let bank = "";

const call = async (handler: any, body: object, id?: unknown) => {
  const req = makeRequest("http://localhost/api/x", { method: id ? "PATCH" : "POST", body: JSON.stringify(body) });
  const res = await (id ? handler(req, { params: Promise.resolve({ id: String(id) }) }) : handler(req));
  return { status: res.status, ...(await res.json()) };
};
// USD 333.33 + 18% IGST 60.00 = USD 393.33
const invoice = (extra: object = {}) =>
  call(createInvoiceRoute, {
    customerId: customer, status: "saved", invoiceDate: "2026-12-10", dueDate: "2027-01-31", placeOfSupply: "Maharashtra",
    lineItems: [{ name: "Consulting", hsn: "998311", qty: 1, unitPrice: 333.33, taxRate: 18 }], currencyId: "USD", exchangeRate: RATE, ...extra,
  });
const pay = (amountReceived: number, invoices: Array<[any, number]>, extra: object = {}) =>
  call(createPaymentRoute, {
    customerId: customer, amountReceived, depositToAccountId: bank, paymentDate: "2026-12-15", status: "paid",
    allocations: invoices.map(([inv, amount]) => ({ invoiceId: inv._id, amount })), ...extra,
  });
const editPayment = (id: unknown, body: object) => call(patchPaymentRoute, body, id);

/** Debit-positive rupee balance of an account, from posted journals. */
const balance = async (accountId: unknown) => {
  const rows = await JournalEntry.find({ tenantId: T, status: "posted", "lineIds.accountId": accountId }).lean<any[]>();
  return r2(rows.flatMap((j) => j.lineIds).filter((l: any) => String(l.accountId) === String(accountId)).reduce((s: number, l: any) => s + l.debit - l.credit, 0));
};
const roleBalance = async (role: any) => balance((await getRoleAccount(T, role))._id);
const gain = async () => balance((await Account.findOne({ tenantId: T, accountClass: "other_income" }).lean<any>())._id);
const loss = () => roleBalance("default_expense");

async function company(tag: string) {
  T = `cor18-${tag}-${Date.now().toString(36)}`;
  await applyStartingChart({ tenantId: T, createdBy: USER, rows: inStartingChart(["ind-as"]) });
  bank = String((await Account.findOne({ tenantId: T, accountClass: "bank" }).lean<any>())._id);
  customer = String((await Customer.create({ tenantId: T, header: { name: "Acme Inc", is_company: true }, contact_details: { email: "pay@acme.test" }, createdBy: USER } as any))._id);
}
const booksHold = async () => {
  expect((await checkLedgerInvariants(T)).ok).toBe(true);
  const ar = await roleBalance("ar_control");
  const aged = await ageOpenItems(T, "ar");
  expect(Object.values(aged.buckets ?? {}).reduce((s: number, v: any) => s + Number(v), 0) / 100).toBeCloseTo(ar, 2);
};

describe.skipIf(!run)("§61.14 COR-18 sales invoices in a foreign currency", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([Account.init(), JournalEntry.init(), Payment.init(), SalesInvoice.init(), EInvoice.init()]);
  }, 60_000);

  it("books, reports and ages an invoice in rupees; needs a rate; leaves rupee invoices as they were", async () => {
    await company("post");
    expect((await invoice({ exchangeRate: undefined })).status).toBe(400);
    expect((await invoice({ exchangeRate: 1 })).status).toBe(400);
    const inv = await invoice();
    expect(inv.status, inv.message).toBe(201);
    expect(await roleBalance("ar_control")).toBe(r2(393.33 * RATE));
    await booksHold();

    const gst = await (await gstReport(makeRequest("http://localhost/api/finance/reports/gst"))).json();
    expect(JSON.stringify(gst)).toContain(String(r2(333.33 * RATE)));
    expect((await checkExtendedInvariants(T)).inv7.ok).toBe(true);

    const inr = await invoice({ currencyId: undefined, exchangeRate: undefined });
    const stored = await SalesInvoice.findById(inv.data._id).lean<any>();
    const storedInr = await SalesInvoice.findById(inr.data._id).lean<any>();
    expect(stored.postedSnapshot.exchangeRate).toBe(RATE);
    expect(storedInr.postedSnapshot.exchangeRate).toBeUndefined();
    const paid = await pay(393.33, [[inr.data, 393.33]]);
    expect(paid.status, paid.message).toBe(201);
    const je = await JournalEntry.findById(paid.data.journalEntryIds[0]).lean<any>();
    expect(je.lineIds.map((l: any) => [l.debit, l.credit, l.currencyId ?? null])).toEqual([[393.33, 0, null], [0, 393.33, null]]);
    await booksHold();
  }, 60_000);

  it("re-books an unpaid rupee invoice at the new rate, and cancelling it clears the ledger", async () => {
    await company("edit");
    const inv = (await invoice({ currencyId: undefined, exchangeRate: undefined })).data;
    expect((await call(patchInvoiceRoute, { currencyId: "USD" }, inv._id)).status).toBe(400);
    const usd = await call(patchInvoiceRoute, { currencyId: "USD", exchangeRate: RATE }, inv._id);
    expect(usd.status, usd.message).toBe(200);
    expect(await roleBalance("ar_control")).toBe(r2(393.33 * RATE));
    await booksHold();
    expect((await call(patchInvoiceRoute, { status: "cancelled" }, inv._id)).status).toBe(200);
    expect(await roleBalance("ar_control")).toBe(0);
    expect(await roleBalance("default_revenue")).toBe(0);
  }, 60_000);

  it("part payments book the realised gain or loss; an edit keeps the rate; a void restores the balance", async () => {
    await company("pay");
    const inv = (await invoice()).data;
    const ar0 = await roleBalance("ar_control");
    const first = await pay(100.11, [[inv, 100.11]], { exchangeRate: 85.5 });
    expect(first.status, first.message).toBe(201);
    expect(await balance(bank)).toBe(r2(100.11 * 85.5));
    expect(await gain()).toBeLessThan(0);
    await booksHold();
    const bankLine = (await JournalEntry.findById(first.data.journalEntryIds[0]).lean<any>()).lineIds.find((l: any) => String(l.accountId) === bank);
    expect(bankLine).toMatchObject({ currencyId: "USD", amountCurrency: 100.11 });

    // The rate on the invoice is fixed once money was booked against it.
    expect((await call(patchInvoiceRoute, { exchangeRate: 90 }, inv._id)).status).toBe(409);

    // Notes only: nothing is posted, the rate stays.
    const noop = await editPayment(first.data._id, { status: "paid", notes: "ref" });
    expect(noop.status, noop.message).toBe(200);
    expect(noop.data.journalEntryIds).toHaveLength(1);
    expect(noop.data.exchangeRate).toBe(85.5);

    // Gain turns into a loss: the gain account goes back to zero.
    const edited = await editPayment(first.data._id, { status: "paid", exchangeRate: 80 });
    expect(edited.status, edited.message).toBe(200);
    expect(await gain()).toBe(0);
    expect(await loss()).toBeGreaterThan(0);
    expect(await balance(bank)).toBe(r2(100.11 * 80));
    await booksHold();

    expect((await editPayment(first.data._id, { status: "paid", currencyId: "EUR", exchangeRate: 90, allocations: [] })).status).toBe(400);

    // The rest closes receivables to the paisa.
    const rest = await pay(293.22, [[inv, 293.22]]);
    expect(rest.status, rest.message).toBe(201);
    expect(await roleBalance("ar_control")).toBe(0);

    expect((await editPayment(rest.data._id, { action: "void" })).status).toBe(200);
    expect((await editPayment(first.data._id, { action: "void" })).status).toBe(200);
    expect(await roleBalance("ar_control")).toBe(ar0);
    expect([await balance(bank), await gain(), await loss()]).toEqual([0, 0, 0]);
    await booksHold();
  }, 60_000);

  it("takes split payments, refuses mixed currencies, and needs a rate for a foreign advance", async () => {
    await company("mix");
    const usd = (await invoice()).data;
    const eur = (await invoice({ currencyId: "EUR", exchangeRate: 91 })).data;
    const inr = (await invoice({ currencyId: undefined, exchangeRate: undefined })).data;
    for (const [other, extra] of [[eur, {}], [inr, {}], [usd, { currencyId: "INR" }]] as const) {
      const allocations: Array<[any, number]> = other === usd ? [[usd, 10]] : [[usd, 5], [other, 5]];
      expect((await pay(10, allocations, extra)).status).toBe(400);
    }
    expect((await pay(100, [], { currencyId: "USD" })).status).toBe(400);
    const advance = await pay(100, [], { currencyId: "USD", exchangeRate: 84 });
    expect(advance.status, advance.message).toBe(201);
    expect(await roleBalance("customer_advance")).toBe(-8400);

    // One receipt over two USD invoices booked at different rates.
    const usd2 = (await invoice({ exchangeRate: 80 })).data;
    expect((await pay(20, [[usd, 10], [usd2, 10]])).status).toBe(400);
    const both = await pay(20, [[usd, 10], [usd2, 10]], { exchangeRate: 82 });
    expect(both.status, both.message).toBe(201);
    await booksHold();

    const row = (extra: object) => ({ clientRowId: randomUUID(), amount: 50, date: "2026-12-16", mode: "Wire", depositToAccountId: bank, ...extra });
    const split = await call(patchInvoiceRoute, { newPayments: [row({ exchangeRate: 90 }), row({})] }, usd2._id);
    expect(split.status, split.message).toBe(200);
    const rates = (await Payment.find({ tenantId: T, "allocations.invoiceId": usd2._id, mode: "Wire" }).lean<any[]>()).map((p) => p.exchangeRate).sort();
    expect(rates).toEqual([80, 90]);
    await booksHold();

    // A rupee receipt from Connect never settles a foreign invoice.
    const match = await matchPayment({ amountMinor: 1000, fields: { invoiceRef: String(usd._id) } } as any, { _id: new mongoose.Types.ObjectId(), tenantId: T }, null);
    expect(match.allocations).toEqual([]);
    expect(match.exception).toContain("USD");
  }, 60_000);

  it("a credit note takes its invoice's currency and rate, and freezes both", async () => {
    await company("cn");
    const inv = (await invoice()).data;
    const note = { isCreditNote: true, originalInvoiceId: inv._id, prefix: "CN-", currencyId: undefined, exchangeRate: undefined };
    expect((await invoice({ ...note, currencyId: "EUR", exchangeRate: 91 })).status).toBe(400);
    const cn = await invoice(note);
    expect(cn.status, cn.message).toBe(201);
    expect(cn.data).toMatchObject({ currencyId: "USD", exchangeRate: RATE });
    expect(await roleBalance("ar_control")).toBe(0);
    expect((await checkExtendedInvariants(T)).inv7.ok).toBe(true);
    for (const id of [inv._id, cn.data._id]) expect((await call(patchInvoiceRoute, { exchangeRate: 90 }, id)).status).toBe(409);
    await call(patchInvoiceRoute, { isCreditNote: false }, cn.data._id);
    expect((await SalesInvoice.findById(cn.data._id).lean<any>()).isCreditNote).toBe(true);
  }, 60_000);
});

describe.skipIf(!run)("§61.14 COR history repair", () => {
  beforeAll(connectDB, 60_000);
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("reports without writing, then clears stub e-invoice data only and never a journal", async () => {
    await company("repair");
    const REAL = "a".repeat(64);
    const oid = () => new mongoose.Types.ObjectId();
    const base = { tenantId: T, customerId: customer, status: "saved", taxableAmount: 1, totalAmount: 1, lineItems: [] };
    const ids = { stub: oid(), sandbox: oid(), real: oid(), usd: oid() };
    await SalesInvoice.collection.insertMany([
      { ...base, _id: ids.stub, number: "S1", eInvoice: true, einvoice: { status: "generated", irn: "STUB-1", ackNo: "9", ewbNo: "123456789012" } },
      { ...base, _id: ids.sandbox, number: "S2", eInvoice: true, einvoice: { status: "generated", irn: "b".repeat(64), signedQrCode: "SANDBOX.QR.x", ewbNo: "123456789012" } },
      { ...base, _id: ids.real, number: "S3", eInvoice: true, einvoice: { status: "generated", irn: REAL, ackNo: "1" } },
      { ...base, _id: ids.usd, number: "S4", currencyId: "USD" },
    ] as any[]);
    await EInvoice.collection.insertMany([
      { tenantId: T, invoiceId: ids.stub, amount: 1, status: "success", irn: "STUB-1", ackNo: "9" },
      { tenantId: T, invoiceId: ids.real, amount: 1, status: "success", irn: REAL },
    ] as any[]);
    await Invoice.collection.insertOne({ tenantId: T, name: "B1", moveType: "in_invoice", state: "posted", currencyId: "USD", exchangeRate: 1, amountTotal: 10 } as any);
    const dep = (ref: string, date: string, extra: object = {}) => ({ tenantId: T, status: "posted", origin: "depreciation", header: { name: `DEP/${ref}/${date}/${randomUUID()}`, ref, date: new Date(date) }, lineIds: [], ...extra });
    await JournalEntry.collection.insertMany([
      dep("Laptop", "2026-11-30T06:30:00Z"), dep("Laptop", "2026-10-31T18:30:00Z"), // 1 November in India
      dep("Van", "2026-11-30T06:30:00Z"), dep("Van", "2026-11-30T06:30:00Z", { isReversed: true }),
      dep("Desk", "2026-11-30T06:30:00Z", { source: { docId: "d1" } }), dep("Desk", "2026-11-30T06:30:00Z", { source: { docId: "d2" } }),
    ] as any[]);
    const snapshot = async () => JSON.stringify([await JournalEntry.find({ tenantId: T }).sort({ _id: 1 }).lean(), await Invoice.find({ tenantId: T }).lean()]);
    const einvoices = async () => JSON.stringify([await SalesInvoice.find({ tenantId: T }).sort({ _id: 1 }).lean(), await EInvoice.find({ tenantId: T }).sort({ _id: 1 }).lean()]);
    const [books, metadata] = [await snapshot(), await einvoices()];

    const dry = await auditAndRepairCorHistory(T);
    expect(dry.dryRun).toBe(true);
    expect(dry.fxAtUnitRate.financeInvoices.map((r) => r.name)).toEqual(["B1"]);
    expect(dry.fxAtUnitRate.salesInvoices.map((r) => r.number)).toEqual(["S4"]);
    expect(dry.duplicateDepreciation.map((d) => [d.ref, d.month, d.entryIds.length])).toEqual([["Laptop", "2026-11", 2]]);
    expect(dry.stubEinvoices.salesInvoices.map((r) => r.number).sort()).toEqual(["S1", "S2"]);
    expect(await einvoices()).toBe(metadata);

    const applied = await auditAndRepairCorHistory(T, { apply: true });
    expect(applied.applied).toEqual({ einvoiceDocsMarkedFailed: 1, salesInvoicesMarkedFailed: 2 });
    expect(applied.stubEinvoices.salesInvoices.find((r) => r.number === "S1")?.einvoice).toMatchObject({ irn: "STUB-1", ackNo: "9" });
    expect(await snapshot()).toBe(books);
    for (const id of [ids.stub, ids.sandbox]) {
      const inv = await SalesInvoice.findById(id).lean<any>();
      expect(inv.einvoice.irn).toBeUndefined();
      expect(inv.einvoice.status).toBe("failed");
      expect(hasRegisteredEwayBill(inv.einvoice)).toBe(false);
    }
    expect((await SalesInvoice.findById(ids.real).lean<any>()).einvoice).toMatchObject({ status: "generated", irn: REAL });
    expect((await auditAndRepairCorHistory(T, { apply: true })).applied).toEqual({ einvoiceDocsMarkedFailed: 0, salesInvoicesMarkedFailed: 0 });
  }, 60_000);

  it("refuses production clusters and a run without tenants", () => {
    for (const host of ["x.uchpvpd.mongodb.net", "x.yliw2l1.mongodb.net"]) {
      expect(refuseUnsafeCorRepairRun({ MONGODB_URI: `mongodb+srv://u:p@${host}/aupulens_test_x` }, ["--all-tenants"])).toMatch(/production/);
    }
    expect(refuseUnsafeCorRepairRun({ MONGODB_URI: "mongodb://127.0.0.1/aupulens_test_x" }, [])).toMatch(/tenants/);
    expect(refuseUnsafeCorRepairRun({ MONGODB_URI: "mongodb://127.0.0.1/aupulens_test_x" }, ["--tenant=a"])).toBeNull();
  });
});
