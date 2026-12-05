/**
 * C-21 (D-14): bill posting/payment and customer-invoice payment are atomic. Real disposable MongoDB that MUST be a
 * single-node replica set (transactions); only auth and the AI-runtime event emitter are mocked. Skipped unless
 * QA_RUN_DB_TESTS=1. The transient-retry case needs `--setParameter enableTestCommands=1` (failCommand fail point).
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import { safeEmitEvent } from "@/lib/aiRuntime/runtime/safeEmit";
import connectDB from "@/lib/db";
import Customer from "@/models/sales/Customer";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import { ensureChartOfAccounts } from "@/lib/accounting/coa-seeder";
import { supportsTransactions } from "@/lib/accounting/financialTransaction";
import { VOUCHER_TYPE } from "@/lib/constants/statuses";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-c21-atomicity";
const USER = new mongoose.Types.ObjectId().toString();
const params = (id: unknown) => ({ params: Promise.resolve({ id: String(id) }) });
const patchReq = (kind: string, id: unknown, body: object) =>
  makeRequest(`http://localhost/api/finance/${kind}/${id}`, { method: "PATCH", body: JSON.stringify(body) });

let partnerId: mongoose.Types.ObjectId;
/** For every journal.posted event: was the journal already committed (visible outside any session) when it fired? */
let eventsSawCommitted: boolean[] = [];

const doc = (moveType: "in_invoice" | "out_invoice", state: string) =>
  Invoice.create({
    tenantId: T, name: `${moveType === "in_invoice" ? "BILL" : "INV"}-${new mongoose.Types.ObjectId()}`, partnerId, moveType, state,
    invoiceDate: new Date(), dueDate: new Date(Date.now() + 30 * 86_400_000), poMatchStatus: "matched",
    invoiceLines: [{ name: "Service", quantity: 1, priceUnit: 100, priceSubtotal: 100 }],
    amountUntaxed: 100, amountTax: 0, amountTotal: 100, amountResidual: 100, paymentState: "not_paid",
  });
const patchBill = async (id: unknown, body: object) => {
  const { PATCH } = await import("@/app/api/finance/bills/[id]/route");
  return PATCH(patchReq("bills", id, body), params(id));
};
const patchInvoice = async (id: unknown, body: object) => {
  const { PATCH } = await import("@/app/api/finance/invoices/[id]/route");
  return PATCH(patchReq("invoices", id, body), params(id));
};
const journals = (voucherType?: string) => JournalEntry.find({ tenantId: T, ...(voucherType ? { voucherType } : {}) }).lean();
const paidInLedger = async (voucherType: string) =>
  (await journals(voucherType)).reduce((sum, je: any) => sum + Number(je.totals?.amountTotal || 0), 0);
const fresh = async (id: unknown) => (await Invoice.findById(id).lean()) as any;

describe.skipIf(!run)("bill/invoice posting and payment atomicity (C-21)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(supportsTransactions()).toBe(true); // these tests mean nothing on a standalone mongod
    await Promise.all([Invoice.init(), JournalEntry.init()]);
    await ensureChartOfAccounts(T, USER);
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "admin" } } as any);
    vi.mocked(safeEmitEvent).mockImplementation(async (_tenant, _key, payload: any) => {
      eventsSawCommitted.push(Boolean(await JournalEntry.exists({ _id: payload.journalEntryId, tenantId: T })));
    });
    partnerId = (await Customer.create({ tenantId: T, header: { name: "Party Co", displayName: "Party Co", is_company: true }, createdBy: new mongoose.Types.ObjectId() }))._id as any;
  }, 60_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    eventsSawCommitted = [];
    await Promise.all([Invoice.deleteMany({ tenantId: T }), JournalEntry.deleteMany({ tenantId: T })]);
  });

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("1. two simultaneous full payments post one payment journal", async () => {
    const b = await doc("in_invoice", "posted");
    const res = await Promise.all([patchBill(b._id, { paymentState: "paid" }), patchBill(b._id, { paymentState: "paid" })]);
    for (const r of res) expect([200, 409]).toContain(r.status);
    expect(await journals(VOUCHER_TYPE.PAYMENT)).toHaveLength(1);
    expect(await paidInLedger(VOUCHER_TYPE.PAYMENT)).toBe(100);
    expect((await fresh(b._id)).amountResidual).toBe(0);
  });

  it("2. two simultaneous partial payments keep ledger paid = total - residual", async () => {
    const b = await doc("in_invoice", "posted");
    const res = await Promise.all([patchBill(b._id, { paymentAmount: 30 }), patchBill(b._id, { paymentAmount: 30 })]);
    for (const r of res) expect([200, 409]).toContain(r.status);
    const ok = res.filter((r) => r.status === 200).length;
    expect(ok).toBeGreaterThanOrEqual(1);
    expect(await journals(VOUCHER_TYPE.PAYMENT)).toHaveLength(ok);
    expect(await paidInLedger(VOUCHER_TYPE.PAYMENT)).toBe(100 - (await fresh(b._id)).amountResidual);
  });

  it("3. a failure after the payment journal, before the bill update, leaves no journal and no balance change", async () => {
    const b = await doc("in_invoice", "posted");
    vi.spyOn(Invoice.prototype, "save").mockRejectedValueOnce(new Error("simulated save failure"));
    const res = await patchBill(b._id, { paymentAmount: 40 });
    expect(res.status).toBe(500);
    expect(await journals()).toHaveLength(0);
    const after = await fresh(b._id);
    expect(after.amountResidual).toBe(100);
    expect(after.paymentState).toBe("not_paid");
    expect(eventsSawCommitted).toHaveLength(0);
  });

  it("4. an aborted post-and-pay on an approved bill rolls back the bill journal too", async () => {
    const b = await doc("in_invoice", "approved");
    // The bill journal is written first; the payment then fails on an unknown payment account.
    const res = await patchBill(b._id, { paymentState: "paid", paymentAccountId: String(new mongoose.Types.ObjectId()) });
    expect(res.status).toBe(500);
    expect(await journals()).toHaveLength(0);
    const after = await fresh(b._id);
    expect(after.state).toBe("approved");
    expect(after.journalId).toBeFalsy();
    expect(after.amountResidual).toBe(100);
    expect(eventsSawCommitted).toHaveLength(0);
  });

  it("5. journal.posted fires only after commit, once per journal", async () => {
    const b = await doc("in_invoice", "approved");
    const res = await patchBill(b._id, { paymentState: "paid" });
    expect(res.status).toBe(200);
    expect(await journals()).toHaveLength(2); // bill journal + payment journal
    expect(eventsSawCommitted).toEqual([true, true]);
    const after = await fresh(b._id);
    expect(after.state).toBe("posted");
    expect(after.amountResidual).toBe(0);
  });

  it("6. a transient transaction error is retried without duplicating the journal or the event", async () => {
    const b = await doc("in_invoice", "approved");
    const createSpy = vi.spyOn(JournalEntry, "create");
    const admin = mongoose.connection.db!.admin();
    // The bill's final findOneAndUpdate (inside the transaction, after the journal insert) fails once as transient.
    await admin.command({ configureFailPoint: "failCommand", mode: { times: 1 }, data: { failCommands: ["findAndModify"], appName: process.env.QA_MONGO_APP_NAME, errorCode: 112, errorLabels: ["TransientTransactionError"] } });
    try {
      const res = await patchBill(b._id, { state: "posted" });
      expect(res.status).toBe(200);
    } finally {
      await admin.command({ configureFailPoint: "failCommand", mode: "off" });
    }
    expect(createSpy.mock.calls.length).toBe(2); // the callback really ran twice
    expect(await journals(VOUCHER_TYPE.PURCHASE)).toHaveLength(1);
    expect(eventsSawCommitted).toEqual([true]);
    expect((await fresh(b._id)).state).toBe("posted");
  });

  it("8a. customer invoices: two simultaneous full receipts post one receipt journal", async () => {
    const inv = await doc("out_invoice", "posted");
    const res = await Promise.all([patchInvoice(inv._id, { paymentState: "paid" }), patchInvoice(inv._id, { paymentState: "paid" })]);
    for (const r of res) expect([200, 409]).toContain(r.status);
    expect(await journals(VOUCHER_TYPE.RECEIPT)).toHaveLength(1);
    expect((await fresh(inv._id)).amountResidual).toBe(0);
  });

  it("8b. customer invoices: a failed save after the receipt journal leaves nothing behind", async () => {
    const inv = await doc("out_invoice", "posted");
    vi.spyOn(Invoice.prototype, "save").mockRejectedValueOnce(new Error("simulated save failure"));
    const res = await patchInvoice(inv._id, { paymentAmount: 50 });
    expect(res.status).toBe(500);
    expect(await journals()).toHaveLength(0);
    expect((await fresh(inv._id)).amountResidual).toBe(100);
  });

  it("production without transaction support refuses with 503 and writes nothing", async () => {
    const b = await doc("in_invoice", "posted");
    vi.stubEnv("NODE_ENV", "production");
    vi.spyOn(mongoose.connection, "getClient").mockReturnValue({ topology: { description: { type: "Single" } } } as any);
    const res = await patchBill(b._id, { paymentState: "paid" });
    expect(res.status).toBe(503);
    expect(await journals()).toHaveLength(0);
    expect((await fresh(b._id)).amountResidual).toBe(100);
  });

  it("non-financial edits don't need a transaction (draft save still works without one in production)", async () => {
    const b = await doc("in_invoice", "draft");
    vi.stubEnv("NODE_ENV", "production");
    vi.spyOn(mongoose.connection, "getClient").mockReturnValue({ topology: { description: { type: "Single" } } } as any);
    const res = await patchBill(b._id, { notes: "edited" });
    expect(res.status).toBe(200);
  });
});
