/**
 * MA-1 atomicity: the invoice write, its journal, each new Payment and its receipt journal commit together or not at
 * all, and a transient error retries from fresh state. Uses a failure injected on the invoice's final save and the
 * server's `failCommand` fail point (needs `--setParameter enableTestCommands=1`). The fail point is global: run this
 * file ALONE, on a disposable single-node replica set. Skipped unless QA_RUN_DB_TESTS=1.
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
import Counter from "@/models/shared/Counter";
import { ensureChartOfAccounts } from "@/lib/accounting/coa-seeder";
import { supportsTransactions } from "@/lib/accounting/financialTransaction";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-ma1-atomicity";
const USER = new mongoose.Types.ObjectId().toString();
const URL = "http://localhost/api/sales/invoices";

let customerId: string;
let cashAccountId: string;
const invoiceBody = (extra: object = {}) => ({
  customerId, invoiceDate: new Date().toISOString(), dueDate: new Date(Date.now() + 30 * 86_400_000).toISOString(), status: "saved",
  lineItems: [{ name: "Service", qty: 1, unitPrice: 1000, discount: 0, discountMode: "percent", taxRate: 0 }], ...extra,
});
const row = (amount: number) => ({ clientRowId: randomUUID(), amount, date: new Date().toISOString(), mode: "Cash", depositToAccountId: cashAccountId });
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
const load = async (id: unknown) => (await (SalesInvoice as any).findById(id).lean()) as any;
const receiptCount = () => JournalEntry.countDocuments({ tenantId: T, "header.name": /^RCPT\// });
const failPoint = (mode: unknown, data?: object) => mongoose.connection.db!.admin().command({ configureFailPoint: "failCommand", mode, ...(data ? { data: { appName: process.env.QA_MONGO_APP_NAME, ...data } } : {}) });

describe.skipIf(!run)("MA-1 split payments are atomic", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(mongoose.connection.host).toMatch(/^(127\.0\.0\.1|localhost)$/);
    expect(supportsTransactions()).toBe(true);
    await Promise.all([(SalesInvoice as any).init(), Payment.init(), JournalEntry.init()]);
    await ensureChartOfAccounts(T, USER);
    cashAccountId = String(((await Account.findOne({ tenantId: T, account_type: "asset_cash" }).lean()) as any)._id);
    customerId = String((await Customer.create({ tenantId: T, header: { name: "Atomic Co", displayName: "Atomic Co", is_company: true }, createdBy: new mongoose.Types.ObjectId() }))._id);
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "sales" } } as any);
  }, 60_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "sales" } } as any);
    await failPoint("off");
    await Promise.all([(SalesInvoice as any).deleteMany({ tenantId: T }), Payment.deleteMany({ tenantId: T }), JournalEntry.deleteMany({ tenantId: T })]);
  });

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("PATCH: a failure after the Payment and receipt journal are written leaves nothing behind", async () => {
    const created = await post(invoiceBody());
    expect(created.status).toBe(201);
    const id = created.json.data._id;
    const before = await load(id);
    const journalsBefore = await JournalEntry.countDocuments({ tenantId: T });

    const save = vi.spyOn((SalesInvoice as any).prototype, "save").mockRejectedValueOnce(new Error("injected invoice save failure"));
    const res = await patch(id, { newPayments: [row(300), row(200)] });
    expect(save).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(400);
    expect(res.json.message).toBe("injected invoice save failure");

    expect(await Payment.countDocuments({ tenantId: T })).toBe(0);
    expect(await receiptCount()).toBe(0);
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(journalsBefore);
    const after = await load(id);
    expect(after.payments).toHaveLength(0);
    expect(after.status).toBe(before.status);
    expect(+new Date(after.updatedAt)).toBe(+new Date(before.updatedAt));
  });

  it("POST: a failure at the final save leaves no invoice, payment or journal", async () => {
    vi.spyOn((SalesInvoice as any).prototype, "save").mockRejectedValueOnce(new Error("injected invoice save failure"));
    const res = await post(invoiceBody({ newPayments: [row(400)], markedFullyPaid: true }));
    expect(res.status).toBe(400);
    expect(await (SalesInvoice as any).countDocuments({ tenantId: T })).toBe(0);
    expect(await Payment.countDocuments({ tenantId: T })).toBe(0);
    expect(await JournalEntry.countDocuments({ tenantId: T })).toBe(0);
  });

  it("a transient error inside the transaction retries from fresh state and records each payment once", async () => {
    const created = await post(invoiceBody());
    const id = created.json.data._id;
    const paymentSeq = async () => ((await Counter.find({ tenantId: T, key: /payment/ }).lean()) as any[]).reduce((sum, c) => sum + c.seq, 0);
    const seqBefore = await paymentSeq();
    // The first insert inside the transaction is the new Payment; fail it once as a transient transaction error.
    await failPoint({ times: 1 }, { failCommands: ["insert"], errorCode: 112, errorLabels: ["TransientTransactionError"] });
    const res = await patch(id, { newPayments: [row(350)] });
    await failPoint("off");
    expect(res.status).toBe(200);
    expect(await Payment.countDocuments({ tenantId: T })).toBe(1);
    expect(await receiptCount()).toBe(1);
    const saved = await load(id);
    expect(saved.payments).toHaveLength(1);
    expect(saved.payments[0].amount).toBe(350);
    expect(saved.status).toBe("partially_paid");
    // The aborted attempt consumed a payment number (counter outside the transaction, D-16.4): proof it retried.
    expect((await paymentSeq()) - seqBefore).toBe(2);
  });
});
