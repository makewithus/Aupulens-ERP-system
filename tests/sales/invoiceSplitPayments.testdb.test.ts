/**
 * MA-1 (D-16): payments entered on the sales invoice form. Each new row (`newPayments`, with a `clientRowId`) becomes
 * a real Payment with a receipt journal named `RCPT/<clientRowId>`, written in the invoice's transaction; stored
 * `payments[]` rows are server-owned; historical unlinked rows stay counted; "Mark as fully paid" and POS keep the
 * cash fallback; an invoice with payments can't go back to draft/cancelled; void/edit in Payments still reverse.
 * Real disposable MongoDB that MUST be a single-node replica set; only auth and the AI-runtime event emitter are
 * mocked. Skipped unless QA_RUN_DB_TESTS=1. The fault-injection cases live in invoiceSplitPaymentAtomicity.testdb.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";
import { randomUUID } from "node:crypto";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Customer from "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Payment from "@/models/sales/Payment";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import TransactionLock from "@/models/finance/TransactionLock";
import { ensureChartOfAccounts } from "@/lib/accounting/coa-seeder";
import { supportsTransactions } from "@/lib/accounting/financialTransaction";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-ma1-split-payments";
const OTHER = "tenant-ma1-other";
const USER = new mongoose.Types.ObjectId().toString();
const URL = "http://localhost/api/sales/invoices";
const FUTURE = new Date(Date.now() + 30 * 86_400_000).toISOString();

let customerId: string;
let cashAccountId: string;
let incomeAccountId: string;
let foreignCashAccountId: string;

const invoiceBody = (extra: object = {}) => ({
  customerId, invoiceDate: new Date().toISOString(), dueDate: FUTURE, status: "saved",
  lineItems: [{ name: "Service", qty: 1, unitPrice: 1000, discount: 0, discountMode: "percent", taxRate: 0 }],
  ...extra,
});
const row = (amount: number, extra: object = {}) => ({ clientRowId: randomUUID(), amount, date: new Date().toISOString(), mode: "Cash", depositToAccountId: cashAccountId, ...extra });
const post = async (body: object) => {
  const { POST } = await import("@/app/api/sales/invoices/route");
  const res = await POST(makeRequest(URL, { method: "POST", body: JSON.stringify(body) }));
  return { status: res.status, json: await res.json() };
};
const patch = async (id: unknown, body: object) => {
  const { PATCH } = await import("@/app/api/sales/invoices/[id]/route");
  const res = await PATCH(makeRequest(`${URL}/${id}`, { method: "PATCH", body: JSON.stringify(body) }), { params: Promise.resolve({ id: String(id) }) });
  return { status: res.status, json: await res.json() };
};
const paymentAction = async (id: unknown, body: object) => {
  const { PATCH } = await import("@/app/api/sales/payments/[id]/route");
  const res = await PATCH(makeRequest(`http://localhost/api/sales/payments/${id}`, { method: "PATCH", body: JSON.stringify(body) }), { params: Promise.resolve({ id: String(id) }) });
  return { status: res.status, json: await res.json() };
};
const load = async (id: unknown) => (await (SalesInvoice as any).findById(id).lean()) as any;
const payments = () => Payment.find({ tenantId: T }).lean() as Promise<any[]>;
const receipts = () => JournalEntry.find({ tenantId: T, "header.name": /^RCPT\// }).lean() as Promise<any[]>;
const createInvoice = async (extra: object = {}) => {
  const res = await post(invoiceBody(extra));
  expect(res.status).toBe(201);
  return res.json.data;
};

describe.skipIf(!run)("MA-1 split payments on the sales invoice", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(mongoose.connection.host).toMatch(/^(127\.0\.0\.1|localhost)$/);
    expect(supportsTransactions()).toBe(true);
    await Promise.all([(SalesInvoice as any).init(), Payment.init(), JournalEntry.init(), TransactionLock.init()]);
    await ensureChartOfAccounts(T, USER);
    await ensureChartOfAccounts(OTHER, USER);
    cashAccountId = String(((await Account.findOne({ tenantId: T, account_type: "asset_cash" }).lean()) as any)._id);
    incomeAccountId = String(((await Account.findOne({ tenantId: T, account_type: "income" }).lean()) as any)._id);
    foreignCashAccountId = String(((await Account.findOne({ tenantId: OTHER, account_type: "asset_cash" }).lean()) as any)._id);
    customerId = String((await Customer.create({ tenantId: T, header: { name: "Split Co", displayName: "Split Co", is_company: true }, createdBy: new mongoose.Types.ObjectId() }))._id);
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "sales" } } as any);
  }, 60_000);

  afterEach(async () => {
    await Promise.all([
      (SalesInvoice as any).deleteMany({ tenantId: T }),
      Payment.deleteMany({ tenantId: T }),
      JournalEntry.deleteMany({ tenantId: T }),
      TransactionLock.deleteMany({ tenantId: T }),
    ]);
  });

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("each new row becomes a real Payment with a receipt journal, linked to the invoice", async () => {
    const rows = [row(300), row(200, { mode: "UPI", notes: "first UPI" })];
    const res = await post(invoiceBody({ newPayments: rows }));
    expect(res.status).toBe(201);
    const invoice = await load(res.json.data._id);
    expect(invoice.status).toBe("partially_paid");
    expect(invoice.payments).toHaveLength(2);
    expect(invoice.payments.every((p: any) => p.paymentId)).toBe(true);

    const stored = await payments();
    expect(stored.map((p) => p.amountReceived).sort()).toEqual([200, 300]);
    for (const p of stored) {
      expect(p).toMatchObject({ status: "paid", unusedAmount: 0 });
      expect(String(p.depositToAccountId)).toBe(cashAccountId);
      expect(String(p.allocations[0].invoiceId)).toBe(String(invoice._id));
    }
    const journals = await receipts();
    expect(journals.map((j) => j.header.name).sort()).toEqual(rows.map((r) => `RCPT/${r.clientRowId}`).sort());
    for (const j of journals) {
      const debit = j.lineIds.find((l: any) => l.debit > 0);
      expect(String(debit.accountId)).toBe(cashAccountId);
    }
  });

  it("stored rows are server-owned: omitted, emptied or forged payments in a PATCH change nothing", async () => {
    const created = await post(invoiceBody({ newPayments: [row(400)] }));
    const id = created.json.data._id;
    const before = (await load(id)).payments;

    expect((await patch(id, { notes: "edited" })).status).toBe(200);
    expect((await patch(id, { payments: [] })).status).toBe(200);
    expect((await patch(id, { payments: [{ amount: 1000, date: new Date(), mode: "Cash", paymentId: new mongoose.Types.ObjectId() }] })).status).toBe(200);

    const after = await load(id);
    expect(after.payments).toHaveLength(1);
    expect(String(after.payments[0].paymentId)).toBe(String(before[0].paymentId));
    expect(after.payments[0].amount).toBe(400);
    expect(after.status).toBe("partially_paid");
    expect(await Payment.countDocuments({ tenantId: T })).toBe(1);
  });

  it("a retried row is recorded once (PATCH replay → 200; a repeated create → 409 with no second invoice)", async () => {
    const invoice = await createInvoice();
    const rows = [row(250)];
    expect((await patch(invoice._id, { newPayments: rows })).status).toBe(200);
    const replay = await patch(invoice._id, { newPayments: rows });
    expect(replay.status).toBe(200);
    expect(await Payment.countDocuments({ tenantId: T })).toBe(1);
    expect((await receipts())).toHaveLength(1);
    expect((await load(invoice._id)).payments).toHaveLength(1);

    const createRows = [row(100)];
    expect((await post(invoiceBody({ newPayments: createRows }))).status).toBe(201);
    const second = await post(invoiceBody({ newPayments: createRows }));
    expect(second.status).toBe(409);
    expect(await (SalesInvoice as any).countDocuments({ tenantId: T })).toBe(2); // the first invoice above + one create
  });

  it("two identical concurrent requests record the payment once", async () => {
    const invoice = await createInvoice();
    const rows = [row(300)];
    const results = await Promise.all([patch(invoice._id, { newPayments: rows }), patch(invoice._id, { newPayments: rows })]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(await Payment.countDocuments({ tenantId: T })).toBe(1);
    expect((await receipts())).toHaveLength(1);
    const saved = await load(invoice._id);
    expect(saved.payments).toHaveLength(1);
    expect(saved.payments[0].amount).toBe(300);
  });

  it("concurrent different rows can't overpay together", async () => {
    const invoice = await createInvoice();
    const results = await Promise.all([patch(invoice._id, { newPayments: [row(600)] }), patch(invoice._id, { newPayments: [row(600)] })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    const saved = await load(invoice._id);
    expect(saved.payments).toHaveLength(1);
    expect(await Payment.countDocuments({ tenantId: T })).toBe(1);
    expect((await receipts())).toHaveLength(1);
  });

  it("refuses an overpayment and writes nothing", async () => {
    const invoice = await createInvoice();
    const res = await patch(invoice._id, { newPayments: [row(700), row(400)] });
    expect(res.status).toBe(400);
    expect(res.json.message).toMatch(/outstanding/);
    expect(await Payment.countDocuments({ tenantId: T })).toBe(0);
    expect((await receipts())).toHaveLength(0);
    expect((await load(invoice._id)).payments).toHaveLength(0);
  });

  it("validates Deposit To (workspace-owned bank/cash) and clientRowId", async () => {
    const invoice = await createInvoice();
    for (const bad of [
      row(100, { depositToAccountId: incomeAccountId }),
      row(100, { depositToAccountId: foreignCashAccountId }),
      row(100, { depositToAccountId: undefined }),
      row(100, { clientRowId: "not-a-uuid" }),
      row(100, { clientRowId: undefined }),
      row(0),
    ]) {
      expect((await patch(invoice._id, { newPayments: [bad] })).status).toBe(400);
    }
    const duplicateKey = row(100);
    expect((await patch(invoice._id, { newPayments: [duplicateKey, { ...duplicateKey }] })).status).toBe(400);
    expect(await Payment.countDocuments({ tenantId: T })).toBe(0);
  });

  it("refuses a payment dated in a locked sales period and writes nothing", async () => {
    const invoice = await createInvoice();
    await TransactionLock.findOneAndUpdate({ tenantId: T, module: "sales" }, { $set: { isLocked: true, lockedUpToDate: new Date("2026-01-31") } }, { upsert: true });
    const res = await patch(invoice._id, { newPayments: [row(100, { date: "2026-01-15T00:00:00.000Z" })] });
    expect(res.status).toBe(400);
    expect(res.json.message).toMatch(/locked/i);
    expect(await Payment.countDocuments({ tenantId: T })).toBe(0);
    expect((await receipts())).toHaveLength(0);
    expect((await load(invoice._id)).payments).toHaveLength(0);
  });

  it("refuses payments on draft and cancelled invoices", async () => {
    expect((await post(invoiceBody({ status: "draft", newPayments: [row(100)] }))).status).toBe(400);
    const draft = await createInvoice({ status: "draft" });
    expect((await patch(draft._id, { newPayments: [row(100)] })).status).toBe(400);
    expect((await patch(draft._id, { status: "cancelled", newPayments: [row(100)] })).status).toBe(400);
    expect(await Payment.countDocuments({ tenantId: T })).toBe(0);
  });

  it("an invoice with recorded payments can't go back to draft or cancelled; one without payments still can", async () => {
    const paid = await post(invoiceBody({ newPayments: [row(1000)] }));
    const id = paid.json.data._id;
    const journalsBefore = await JournalEntry.countDocuments({ tenantId: T });
    for (const status of ["draft", "cancelled"]) {
      const res = await patch(id, { status });
      expect(res.status).toBe(409);
    }
    expect((await load(id)).status).toBe("paid");
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(journalsBefore); // no revenue reversal

    const unpaid = await createInvoice();
    expect((await patch(unpaid._id, { status: "draft" })).status).toBe(200);
  });

  it("historical unlinked rows stay, still count as paid, and limit new payments", async () => {
    const invoice = await createInvoice();
    await (SalesInvoice as any).updateOne({ _id: invoice._id, tenantId: T }, { $push: { payments: { amount: 400, date: new Date(), mode: "Cash", notes: "legacy" } } });

    expect((await patch(invoice._id, { newPayments: [row(700)] })).status).toBe(400); // only 600 outstanding
    expect((await patch(invoice._id, { newPayments: [row(600)] })).status).toBe(200);
    const saved = await load(invoice._id);
    expect(saved.status).toBe("paid");
    expect(saved.payments).toHaveLength(2);
    const legacy = saved.payments.find((p: any) => p.notes === "legacy");
    expect(legacy.paymentId ?? null).toBeNull();
    expect(legacy.amount).toBe(400);
    expect(await Payment.countDocuments({ tenantId: T })).toBe(1);
  });

  it("'Mark as fully paid' with new rows settles only the remainder", async () => {
    const res = await post(invoiceBody({ newPayments: [row(300)], markedFullyPaid: true }));
    expect(res.status).toBe(201);
    const invoice = await load(res.json.data._id);
    expect(invoice.status).toBe("paid");
    const stored = await payments();
    expect(stored.map((p) => p.amountReceived).sort((a, b) => a - b)).toEqual([300, 700]);
    expect(stored.find((p) => p.amountReceived === 700)!.mode).toBe("Marked as Fully Paid");
  });

  it("POS (markedFullyPaid, no rows, no Deposit To) still records one payment to the default cash account", async () => {
    const res = await post(invoiceBody({ status: "paid", markedFullyPaid: true, paymentMode: "upi", paymentTerms: "immediate" }));
    expect(res.status).toBe(201);
    expect((await load(res.json.data._id)).status).toBe("paid");
    const stored = await payments();
    expect(stored).toHaveLength(1);
    expect(stored[0].depositToAccountId ?? null).toBeNull();
    expect(stored[0].journalEntryIds).toHaveLength(1);
  });

  it("void and edit in Payments still reverse correctly after the invoice is edited", async () => {
    const created = await post(invoiceBody({ newPayments: [row(500)] }));
    const id = created.json.data._id;
    expect((await patch(id, { notes: "edit after payment" })).status).toBe(200); // used to detach the payment
    const paymentId = (await load(id)).payments[0].paymentId;

    expect((await paymentAction(paymentId, { status: "paid", notes: "re-saved" })).status).toBe(200);
    expect((await load(id)).payments).toHaveLength(1); // not duplicated

    expect((await paymentAction(paymentId, { action: "void" })).status).toBe(200);
    const after = await load(id);
    expect(after.payments).toHaveLength(0);
    expect(after.status).toBe("saved");
  });
});
