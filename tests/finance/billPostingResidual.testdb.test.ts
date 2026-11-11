/**
 * C-44: a bill's payment amount comes from its stored amountResidual, while posting puts its full total in payables.
 * Posting an approved bill now sets the residual to the total (nothing can be paid before posting), inside the C-21
 * transaction, so a stale residual from before MA-2 can't under- or over-pay. Already-posted bills keep their residual.
 * Real disposable MongoDB that MUST be a single-node replica set; only auth and the AI-runtime event emitter are mocked.
 * Skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Customer from "@/models/sales/Customer";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import Account from "@/models/finance/Account";
import { ensureChartOfAccounts } from "@/lib/accounting/coa-seeder";
import { supportsTransactions } from "@/lib/accounting/financialTransaction";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-c44-bill-residual";
const USER = new mongoose.Types.ObjectId().toString();

let partnerId: mongoose.Types.ObjectId;
let payableId: string;

/** A bill as stored before MA-2: its residual can differ from its total. */
const bill = (state: string, total: number, residual: number, extra: object = {}) =>
  Invoice.create({
    tenantId: T, name: `BILL-${new mongoose.Types.ObjectId()}`, partnerId, moveType: "in_invoice", state,
    invoiceDate: new Date(), dueDate: new Date(Date.now() + 30 * 86_400_000), poMatchStatus: "matched",
    invoiceLines: [{ name: "Service", quantity: 1, priceUnit: total, priceSubtotal: total }],
    amountUntaxed: total, amountTax: 0, amountTotal: total, amountResidual: residual, paymentState: "not_paid", ...extra,
  });
const patch = async (id: unknown, body: object) => {
  const { PATCH } = await import("@/app/api/finance/bills/[id]/route");
  const req = makeRequest(`http://localhost/api/finance/bills/${id}`, { method: "PATCH", body: JSON.stringify(body) });
  return PATCH(req, { params: Promise.resolve({ id: String(id) }) });
};
const load = async (id: unknown) => (await Invoice.findById(id).lean()) as any;
const journalsFor = (id: unknown, voucherType?: string) =>
  JournalEntry.find({ tenantId: T, "lineIds.sourceId": id, ...(voucherType ? { voucherType } : {}) }).lean();
const paidInLedger = async (id: unknown) =>
  (await journalsFor(id, "payment")).reduce((sum, j: any) => sum + Number(j.totals?.amountTotal || 0), 0);
/** What payables still owes on this bill: credits minus debits on the payable account for this bill's lines. */
const payablesOpen = async (id: unknown) => {
  let open = 0;
  for (const j of (await journalsFor(id)) as any[]) {
    for (const l of j.lineIds) if (String(l.sourceId) === String(id) && String(l.accountId) === payableId) open += (l.credit || 0) - (l.debit || 0);
  }
  return Math.round(open * 100) / 100;
};
const markPaid = (id: unknown) => patch(id, { status: "paid", paidDate: new Date().toISOString() });

describe.skipIf(!run)("posting an approved bill sets its residual to its total (C-44)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(mongoose.connection.host).toMatch(/^(127\.0\.0\.1|localhost)$/);
    expect(supportsTransactions()).toBe(true); // these tests mean nothing on a standalone mongod
    await Promise.all([Invoice.init(), JournalEntry.init()]);
    await ensureChartOfAccounts(T, USER);
    payableId = String(((await Account.findOne({ tenantId: T, account_type: "liability_payable" }).lean()) as any)._id);
    partnerId = (await Customer.create({ tenantId: T, header: { name: "Vendor Co", displayName: "Vendor Co", is_company: true }, createdBy: new mongoose.Types.ObjectId() }))._id as any;
  }, 60_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all([Invoice.deleteMany({ tenantId: T }), JournalEntry.deleteMany({ tenantId: T })]);
  });

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  const asAdmin = () => vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "admin" } } as any);

  it("approved bill with a stale low residual, then payables Mark Paid: pays the full total", async () => {
    asAdmin();
    const b = await bill("approved", 300, 100);
    expect((await markPaid(b._id)).status).toBe(200);
    expect(await paidInLedger(b._id)).toBe(300);
    expect(await payablesOpen(b._id)).toBe(0);
    expect(await load(b._id)).toMatchObject({ state: "posted", paymentState: "paid", amountResidual: 0 });
  });

  it("approved bill with a stale high residual, then Mark Paid: pays the total, never more", async () => {
    asAdmin();
    const b = await bill("approved", 100, 250);
    expect((await markPaid(b._id)).status).toBe(200);
    expect(await paidInLedger(b._id)).toBe(100);
    expect(await payablesOpen(b._id)).toBe(0);
  });

  it("bill scheduled before the correction (in_payment, stale), then Execute Payment: pays the full total", async () => {
    asAdmin();
    const b = await bill("approved", 300, 100, { paymentState: "in_payment" });
    expect((await patch(b._id, { paymentState: "paid", paidDate: new Date().toISOString() })).status).toBe(200);
    expect(await paidInLedger(b._id)).toBe(300);
    expect(await payablesOpen(b._id)).toBe(0);
  });

  it("Post to GL on a stale bill, then payment: posting sets the residual to the total and the payment clears it", async () => {
    asAdmin();
    const b = await bill("approved", 300, 100);
    expect((await patch(b._id, { state: "posted" })).status).toBe(200);
    expect(await load(b._id)).toMatchObject({ state: "posted", amountResidual: 300 });
    expect(await payablesOpen(b._id)).toBe(300);
    expect((await patch(b._id, { paymentState: "paid" })).status).toBe(200);
    expect(await paidInLedger(b._id)).toBe(300);
    expect(await payablesOpen(b._id)).toBe(0);
  });

  it("post and pay in one request (Post to GL branch, then the payment): pays the full total", async () => {
    asAdmin();
    const b = await bill("approved", 300, 100);
    expect((await patch(b._id, { state: "posted", paymentState: "paid" })).status).toBe(200);
    expect(await paidInLedger(b._id)).toBe(300);
    expect(await payablesOpen(b._id)).toBe(0);
    expect(await load(b._id)).toMatchObject({ state: "posted", paymentState: "paid", amountResidual: 0 });
  });

  it("an already-posted bill keeps its residual: after a partial payment only the rest is paid", async () => {
    asAdmin();
    const b = await bill("approved", 300, 300);
    expect((await patch(b._id, { state: "posted" })).status).toBe(200);
    expect((await patch(b._id, { paymentAmount: 120 })).status).toBe(200);
    expect(await load(b._id)).toMatchObject({ amountResidual: 180, paymentState: "partial" });
    expect((await markPaid(b._id)).status).toBe(200);
    expect(await paidInLedger(b._id)).toBe(300);
    expect(await payablesOpen(b._id)).toBe(0);
    expect(await load(b._id)).toMatchObject({ amountResidual: 0, paymentState: "paid" });
  });

  it("an already-posted bill's stored residual is not reset by a payment (no history is recalculated)", async () => {
    asAdmin();
    const b = await bill("posted", 300, 180, { paymentState: "partial" });
    expect((await markPaid(b._id)).status).toBe(200);
    expect(await paidInLedger(b._id)).toBe(180);
  });

  it.each([
    ["Post to GL", { state: "posted" }],
    ["payment on an approved bill", { status: "paid" }],
  ])("%s: a failure after posting rolls back the journal and the residual together", async (_label, body) => {
    asAdmin();
    const b = await bill("approved", 300, 100);
    vi.spyOn(Invoice.prototype, "save").mockRejectedValueOnce(new Error("simulated save failure"));
    expect((await patch(b._id, body)).status).toBe(500);
    expect(await journalsFor(b._id)).toHaveLength(0);
    expect(await load(b._id)).toMatchObject({ state: "approved", amountResidual: 100, paymentState: "not_paid" });
  });
});
