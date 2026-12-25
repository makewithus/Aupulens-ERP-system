/**
 * MA-2 / MA-3: bill payment and accounting fields are server-owned. PATCH never takes `amountResidual` or `moveType`
 * from the client, only accepts `paymentState` as a scheduled payment (not_paid -> in_payment) or a real payment
 * request (paid / paymentAmount), and only keeps `paidDate` for that payment. POST always creates an unpaid bill
 * whose residual is its total. Real disposable MongoDB (a replica set, so the C-21 payment path runs in its
 * transaction); only auth and the AI-runtime event emitter are mocked. Skipped unless QA_RUN_DB_TESTS=1.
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
import { ensureChartOfAccounts } from "@/lib/accounting/coa-seeder";
import { supportsTransactions } from "@/lib/accounting/financialTransaction";
import { VOUCHER_TYPE } from "@/lib/constants/statuses";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-ma2-ma3-bills";
const USER = new mongoose.Types.ObjectId().toString();

let partnerId: mongoose.Types.ObjectId;

const line = (qty: number) => ({ name: "Service", quantity: qty, priceUnit: 100, priceSubtotal: qty * 100 });
const bill = (state: string, extra: object = {}) =>
  Invoice.create({
    tenantId: T, name: `BILL-${new mongoose.Types.ObjectId()}`, partnerId, moveType: "in_invoice", state,
    invoiceDate: new Date(), dueDate: new Date(Date.now() + 30 * 86_400_000), poMatchStatus: "matched",
    invoiceLines: [line(1)], amountUntaxed: 100, amountTax: 0, amountTotal: 100, amountResidual: 100, paymentState: "not_paid",
    ...extra,
  });
const patch = async (id: unknown, body: object) => {
  const { PATCH } = await import("@/app/api/finance/bills/[id]/route");
  const req = makeRequest(`http://localhost/api/finance/bills/${id}`, { method: "PATCH", body: JSON.stringify(body) });
  return PATCH(req, { params: Promise.resolve({ id: String(id) }) });
};
const post = async (body: object) => {
  const { POST } = await import("@/app/api/finance/bills/route");
  return POST(makeRequest("http://localhost/api/finance/bills", { method: "POST", body: JSON.stringify(body) }));
};
const load = async (id: unknown) => (await Invoice.findById(id).lean()) as any;
const paymentJournals = () => JournalEntry.countDocuments({ tenantId: T, voucherType: VOUCHER_TYPE.PAYMENT });
const FORGED_DATE = "2026-06-15T00:00:00.000Z";

describe.skipIf(!run)("bill payment and accounting fields are server-owned (MA-2, MA-3)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(mongoose.connection.host).toMatch(/^(127\.0\.0\.1|localhost)$/);
    expect(supportsTransactions()).toBe(true);
    await Promise.all([Invoice.init(), JournalEntry.init()]);
    await ensureChartOfAccounts(T, USER);
    partnerId = (await Customer.create({ tenantId: T, header: { name: "Vendor Co", displayName: "Vendor Co", is_company: true }, createdBy: new mongoose.Types.ObjectId() }))._id as any;
  }, 60_000);

  afterEach(async () => {
    await Promise.all([Invoice.deleteMany({ tenantId: T }), JournalEntry.deleteMany({ tenantId: T })]);
  });

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  // auth is reset by vitest's mock between files only; set it per test to be safe.
  const asAdmin = () => vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "admin" } } as any);

  describe("MA-2: PATCH", () => {
    it("ignores a client amountResidual and moveType; an unposted bill's residual is its total", async () => {
      asAdmin();
      const b = await bill("draft", { amountResidual: 37 }); // stale residual from before the fix
      const res = await patch(b._id, { amountResidual: 1, moveType: "out_invoice", discrepancyNotes: "edited" });
      expect(res.status).toBe(200);
      expect(await load(b._id)).toMatchObject({ amountResidual: 100, moveType: "in_invoice", discrepancyNotes: "edited" });
    });

    it("an edited draft's residual follows its new total (the form echoes the old residual)", async () => {
      asAdmin();
      const b = await bill("draft");
      const res = await patch(b._id, { invoiceLines: [line(3)], amountUntaxed: 300, amountTotal: 300, amountResidual: 100 });
      expect(res.status).toBe(200);
      expect(await load(b._id)).toMatchObject({ amountTotal: 300, amountResidual: 300 });
    });

    it("a posted bill's residual can't be changed by the client", async () => {
      asAdmin();
      const b = await bill("posted", { amountResidual: 60, paymentState: "partial" });
      expect((await patch(b._id, { amountResidual: 0, discrepancyNotes: "x" })).status).toBe(200);
      expect(await load(b._id)).toMatchObject({ amountResidual: 60, paymentState: "partial" });
    });

    it.each([
      ["not_paid -> partial", "draft", "not_paid", "partial"],
      ["in_payment -> not_paid", "approved", "in_payment", "not_paid"],
      ["paid -> in_payment", "posted", "paid", "in_payment"],
      ["not_paid -> overdue", "approved", "not_paid", "overdue"],
    ])("ignores a client payment-state change (%s)", async (_label, state, stored, requested) => {
      asAdmin();
      const b = await bill(state, { paymentState: stored, ...(stored === "paid" ? { amountResidual: 0 } : {}) });
      const res = await patch(b._id, { paymentState: requested, discrepancyNotes: "x" });
      expect(res.status).toBe(200);
      expect((await load(b._id)).paymentState).toBe(stored);
      expect(await paymentJournals()).toBe(0);
    });

    it("a paidDate can't be forged through a general PATCH", async () => {
      asAdmin();
      const b = await bill("approved");
      expect((await patch(b._id, { paidDate: FORGED_DATE, discrepancyNotes: "x" })).status).toBe(200);
      expect((await load(b._id)).paidDate).toBeUndefined();
    });

    it("Schedule Payment still works (approved, not_paid -> in_payment)", async () => {
      asAdmin();
      const b = await bill("approved");
      const res = await patch(b._id, { paymentState: "in_payment", paymentScheduledDate: new Date().toISOString() });
      expect(res.status).toBe(200);
      expect((await load(b._id)).paymentState).toBe("in_payment");
    });

    it("Execute Payment still posts and pays in full, dated by the payment (C-21 path)", async () => {
      asAdmin();
      const b = await bill("approved", { paymentState: "in_payment" });
      const paidOn = new Date(Date.now() - 86_400_000).toISOString();
      const res = await patch(b._id, { paymentState: "paid", paidDate: paidOn });
      expect(res.status).toBe(200);
      const after = await load(b._id);
      expect(after).toMatchObject({ state: "posted", paymentState: "paid", amountResidual: 0 });
      expect(+new Date(after.paidDate)).toBe(+new Date(paidOn));
      expect(await paymentJournals()).toBe(1);
    });

    it("payables Mark Paid ({status: paid, paidDate}) still pays a posted bill", async () => {
      asAdmin();
      const b = await bill("posted");
      expect((await patch(b._id, { status: "paid", paidDate: new Date().toISOString() })).status).toBe(200);
      expect(await load(b._id)).toMatchObject({ paymentState: "paid", amountResidual: 0 });
      expect(await paymentJournals()).toBe(1);
    });

    it("a partial payment reduces the residual and does not store the request's paidDate", async () => {
      asAdmin();
      const b = await bill("posted");
      expect((await patch(b._id, { paymentAmount: 40, paidDate: FORGED_DATE })).status).toBe(200);
      const after = await load(b._id);
      expect(after.amountResidual).toBe(60);
      expect(after.paymentState).not.toBe("paid");
      expect(after.paidDate).toBeUndefined();
      expect(await paymentJournals()).toBe(1);
    });

    it.each([{ status: "paid" }, { paymentAmount: 40 }])("refuses a payment date that is not a date (%o)", async (payment) => {
      asAdmin();
      const b = await bill("posted");
      expect((await patch(b._id, { ...payment, paidDate: "not-a-date" })).status).toBe(400);
      expect(await load(b._id)).toMatchObject({ paymentState: "not_paid", amountResidual: 100 });
      expect(await paymentJournals()).toBe(0);
    });

    it("re-saving a paid bill (the form echoes paymentState: paid) does not pay it again", async () => {
      asAdmin();
      const b = await bill("posted");
      expect((await patch(b._id, { paymentState: "paid" })).status).toBe(200);
      const paid = await load(b._id);
      // The payment fields the form sends back on save (amounts of a posted bill are guarded separately).
      const echo = { state: paid.state, moveType: paid.moveType, paymentState: paid.paymentState, amountResidual: paid.amountResidual, paidDate: paid.paidDate };
      const res = await patch(b._id, { ...echo, discrepancyNotes: "re-saved" });
      expect(res.status).toBe(200);
      expect(await paymentJournals()).toBe(1);
      const after = await load(b._id);
      expect(after).toMatchObject({ paymentState: "paid", amountResidual: 0, discrepancyNotes: "re-saved" });
      expect(+new Date(after.paidDate)).toBe(+new Date(paid.paidDate));
    });
  });

  it("GET: Total Payable counts posted unpaid bills only, in rupees (matches Payables ageing, F67)", async () => {
    asAdmin();
    await bill("posted", { amountResidual: 60, paymentState: "partial" }); // 60
    await bill("posted", { currencyId: "USD", exchangeRate: 85.5, amountResidual: 40, paymentState: "partial" }); // 3,420
    await bill("draft", { currencyId: "USD", exchangeRate: 80 }); // 8,000 — not posted yet, excluded from Total Payable
    await bill("posted", { amountResidual: 0, paymentState: "paid" });
    await bill("cancelled");
    const { GET } = await import("@/app/api/finance/bills/route");
    const { stats } = await (await GET(makeRequest("http://localhost/api/finance/bills"))).json();
    expect(stats).toMatchObject({ totalPayable: 3_480, pendingCount: 3, paidCount: 1 });
  });

  describe("MA-3: POST", () => {
    it("ignores a forged residual, payment state and paidDate; the bill starts unpaid at its total", async () => {
      asAdmin();
      const res = await post({
        partnerId, invoiceDate: new Date().toISOString(), invoiceLines: [line(2)], amountUntaxed: 200, amountTax: 0, amountTotal: 200,
        amountResidual: 0, paymentState: "paid", paidDate: FORGED_DATE,
      });
      expect(res.status).toBe(200);
      const created = await load((await res.json()).item._id);
      expect(created).toMatchObject({ state: "draft", paymentState: "not_paid", amountTotal: 200, amountResidual: 200 });
      expect(created.paidDate).toBeUndefined();
    });

    it("the bills screen's create payload still works", async () => {
      asAdmin();
      const res = await post({
        moveType: "in_invoice", partnerId, invoiceDate: new Date().toISOString(), dueDate: new Date().toISOString(),
        invoiceLines: [line(1)], state: "draft", currencyId: "INR", amountUntaxed: 100, amountTax: 0, amountTotal: 100,
        paymentState: "not_paid", poMatchType: "2_way", poMatchStatus: "pending", manualReviewRequired: false,
      });
      expect(res.status).toBe(200);
      expect(await load((await res.json()).item._id)).toMatchObject({ state: "draft", paymentState: "not_paid", amountResidual: 100 });
    });

    it("the payables 'Add bill' payload (vendor name, items, totals) still works", async () => {
      asAdmin();
      const res = await post({
        billNumber: "VB-1", vendorName: "Vendor Co", vendorEmail: "", items: [{ description: "Rent", quantity: 1, rate: 500, amount: 500 }],
        subtotal: 500, taxRate: 18, taxAmount: 90, total: 590, currency: "INR", status: "pending", issueDate: new Date().toISOString().slice(0, 10), dueDate: "",
      });
      expect(res.status).toBe(200);
      expect(await load((await res.json()).item._id)).toMatchObject({ paymentState: "not_paid", amountTotal: 590, amountResidual: 590 });
    });

    it("C-37 still refuses a non-draft state", async () => {
      asAdmin();
      const res = await post({ partnerId, invoiceLines: [line(1)], amountTotal: 100, state: "approved" });
      expect(res.status).toBe(400);
    });
  });
});
