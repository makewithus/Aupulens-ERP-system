/**
 * MA-4: /api/finance/invoices takes no accounting state from the client. POST always creates an unpaid draft customer
 * invoice (residual = total) with tenant-checked references; PATCH validates state changes, never posts, and changes
 * the residual, payment state and paid date only through the C-21 payment branch. Vendor bills here only take a
 * payment (posted bills); everything else goes through /api/finance/bills. Real disposable MongoDB that MUST be a
 * single-node replica set; only auth and the AI-runtime event emitter are mocked. Skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Customer from "@/models/sales/Customer";
import Product from "@/models/inventory/Product";
import Invoice from "@/models/finance/Invoice";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import TransactionLock from "@/models/finance/TransactionLock";
import { ensureChartOfAccounts } from "@/lib/accounting/coa-seeder";
import { supportsTransactions } from "@/lib/accounting/financialTransaction";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-ma4-finance-invoices";
const OTHER = "tenant-ma4-other";
const USER = new mongoose.Types.ObjectId().toString();
const FORGED_DATE = "2020-01-01T00:00:00.000Z";

let partnerId: mongoose.Types.ObjectId;
let foreignAccountId: string;
let foreignProductId: string;

const doc = (moveType: "out_invoice" | "in_invoice", state: string, extra: object = {}) =>
  Invoice.create({
    tenantId: T, name: `${moveType === "out_invoice" ? "INV" : "BILL"}-${new mongoose.Types.ObjectId()}`, partnerId, moveType, state,
    invoiceDate: new Date(), dueDate: new Date(Date.now() + 30 * 86_400_000), poMatchStatus: "matched",
    invoiceLines: [{ name: "Service", quantity: 1, priceUnit: 100, priceSubtotal: 100 }],
    amountUntaxed: 100, amountTax: 0, amountTotal: 100, amountResidual: 100, paymentState: "not_paid", ...extra,
  });
const post = async (body: object) => {
  const { POST } = await import("@/app/api/finance/invoices/route");
  return POST(makeRequest("http://localhost/api/finance/invoices", { method: "POST", body: JSON.stringify(body) }));
};
const route = async (method: "PATCH" | "DELETE", id: unknown, body?: object) => {
  const mod = await import("@/app/api/finance/invoices/[id]/route");
  const req = makeRequest(`http://localhost/api/finance/invoices/${id}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
  return mod[method](req, { params: Promise.resolve({ id: String(id) }) });
};
const patch = (id: unknown, body: object) => route("PATCH", id, body);
const load = async (id: unknown) => (await Invoice.findById(id).lean()) as any;
const journals = (id: unknown) => JournalEntry.find({ tenantId: T, "lineIds.sourceId": id }).lean();
const validInvoice = { partnerId: undefined as unknown, dueDate: new Date(Date.now() + 86_400_000).toISOString(), invoiceLines: [{ name: "Service", quantity: 2, priceUnit: 50, priceSubtotal: 100 }], amountUntaxed: 100, amountTax: 0, amountTotal: 100 };

describe.skipIf(!run)("finance invoice API integrity (MA-4)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(mongoose.connection.host).toMatch(/^(127\.0\.0\.1|localhost)$/);
    expect(supportsTransactions()).toBe(true);
    await Promise.all([Invoice.init(), JournalEntry.init(), TransactionLock.init()]);
    await ensureChartOfAccounts(T, USER);
    await ensureChartOfAccounts(OTHER, USER);
    foreignAccountId = String(((await Account.findOne({ tenantId: OTHER, account_type: "asset_receivable" }).lean()) as any)._id);
    foreignProductId = String((await Product.create({ createdBy: USER, tenantId: OTHER, header: { name: "Other" }, tab_general_information: { type: "consu", default_code: "O-1", list_price: 1, standard_price: 1 } }))._id);
    partnerId = (await Customer.create({ tenantId: T, header: { name: "Party Co", displayName: "Party Co", is_company: true }, createdBy: new mongoose.Types.ObjectId() }))._id as any;
    validInvoice.partnerId = partnerId;
  }, 60_000);

  afterEach(async () => {
    await Promise.all([Invoice.deleteMany({ tenantId: T }), JournalEntry.deleteMany({ tenantId: T }), TransactionLock.deleteMany({ tenantId: T })]);
  });

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  const asFinance = () => vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "finance" } } as any);

  describe("POST", () => {
    it("ignores a forged state, residual, payment state and paid date: a new invoice is an unpaid draft at its total", async () => {
      asFinance();
      const res = await post({ ...validInvoice, state: "posted", amountResidual: 0, paymentState: "paid", paidDate: FORGED_DATE });
      expect(res.status).toBe(201);
      const created = await load((await res.json()).invoice._id);
      expect(created).toMatchObject({ state: "draft", paymentState: "not_paid", amountTotal: 100, amountResidual: 100, moveType: "out_invoice" });
      expect(created.paidDate).toBeUndefined();
      expect(await journals(created._id)).toHaveLength(0);
    });

    it("can't create a vendor bill (moveType is server-set; bills are created through /api/finance/bills)", async () => {
      asFinance();
      const res = await post({ ...validInvoice, moveType: "in_invoice" });
      expect(res.status).toBe(201);
      expect((await load((await res.json()).invoice._id)).moveType).toBe("out_invoice");
    });

    it.each([
      ["a foreign receivable account", () => ({ receivableAccountId: foreignAccountId })],
      ["a foreign product on a line", () => ({ invoiceLines: [{ ...validInvoice.invoiceLines[0], productId: foreignProductId }] })],
    ])("refuses %s", async (_label, extra) => {
      asFinance();
      expect((await post({ ...validInvoice, ...extra() })).status).toBe(400);
      expect(await Invoice.countDocuments({ tenantId: T })).toBe(0);
    });
  });

  describe("PATCH: customer invoices", () => {
    it("ignores a forged residual, payment state and paid date", async () => {
      asFinance();
      const inv = await doc("out_invoice", "posted");
      const res = await patch(inv._id, { amountResidual: 0, paymentState: "partial", paidDate: FORGED_DATE });
      expect(res.status).toBe(200);
      const after = await load(inv._id);
      expect(after).toMatchObject({ amountResidual: 100, paymentState: "not_paid" });
      expect(after.paidDate).toBeUndefined();
    });

    it("can't force posted (there is no posting path here)", async () => {
      asFinance();
      const inv = await doc("out_invoice", "approved");
      expect((await patch(inv._id, { state: "posted" })).status).toBe(400);
      expect((await load(inv._id)).state).toBe("approved");
      expect(await journals(inv._id)).toHaveLength(0);
    });

    it("rejects an invalid transition and allows a valid one", async () => {
      asFinance();
      const inv = await doc("out_invoice", "draft");
      const bad = await patch(inv._id, { state: "approved" });
      expect(bad.status).toBe(400);
      expect((await bad.json()).error).toContain("Invalid state transition");
      expect((await patch(inv._id, { state: "pending_approval" })).status).toBe(200);
      expect((await load(inv._id)).state).toBe("pending_approval");
      expect((await patch(inv._id, { state: "pending_approval", dueDate: new Date().toISOString() })).status).toBe(200); // same state = no transition
    });

    it("a payment still works: full receipt clears the balance with one journal", async () => {
      asFinance();
      const inv = await doc("out_invoice", "posted");
      expect((await patch(inv._id, { paymentState: "paid" })).status).toBe(200);
      expect(await load(inv._id)).toMatchObject({ paymentState: "paid", amountResidual: 0 });
      expect(await journals(inv._id)).toHaveLength(1);
    });

    it("a partial payment reduces the balance", async () => {
      asFinance();
      const inv = await doc("out_invoice", "posted");
      expect((await patch(inv._id, { paymentAmount: 40 })).status).toBe(200);
      expect(await load(inv._id)).toMatchObject({ paymentState: "partial", amountResidual: 60 });
    });

    it("a payment dated in a locked sales period is refused and writes nothing", async () => {
      asFinance();
      const inv = await doc("out_invoice", "posted", { invoiceDate: new Date("2026-04-15T10:00:00Z") });
      await TransactionLock.findOneAndUpdate({ tenantId: T, module: "sales" }, { $set: { isLocked: true, lockedUpToDate: new Date("2026-03-31") } }, { upsert: true });
      expect((await patch(inv._id, { paymentState: "paid", paidDate: "2026-03-10T10:00:00Z" })).status).toBe(403);
      expect(await load(inv._id)).toMatchObject({ paymentState: "not_paid", amountResidual: 100 });
      expect(await journals(inv._id)).toHaveLength(0);
    });
  });

  describe("vendor bills", () => {
    it("a posted bill can still be paid here (same payment service as the bills route)", async () => {
      asFinance();
      const b = await doc("in_invoice", "posted");
      expect((await patch(b._id, { paymentState: "paid" })).status).toBe(200);
      expect(await load(b._id)).toMatchObject({ paymentState: "paid", amountResidual: 0 });
      expect(await journals(b._id)).toHaveLength(1);
    });

    it("a payment on a bill in a locked purchases period is refused", async () => {
      asFinance();
      const b = await doc("in_invoice", "posted", { invoiceDate: new Date("2026-04-15T10:00:00Z") });
      await TransactionLock.findOneAndUpdate({ tenantId: T, module: "purchases" }, { $set: { isLocked: true, lockedUpToDate: new Date("2026-03-31") } }, { upsert: true });
      expect((await patch(b._id, { paymentState: "paid", paidDate: "2026-03-10T10:00:00Z" })).status).toBe(403);
      expect(await journals(b._id)).toHaveLength(0);
    });

    it.each([
      ["a forged residual", { amountResidual: 1 }],
      ["a forged payment state", { paymentState: "partial" }],
      ["a state change", { state: "approved" }],
      ["a state change together with a payment", { state: "cancelled", paymentState: "paid" }],
    ])("refuses %s and changes nothing", async (_label, body) => {
      asFinance();
      const b = await doc("in_invoice", "posted");
      expect((await patch(b._id, body)).status).toBe(400);
      expect(await load(b._id)).toMatchObject({ state: "posted", amountResidual: 100, paymentState: "not_paid" });
      expect(await journals(b._id)).toHaveLength(0);
    });

    it("can't be deleted here (the bills route also refreshes PO billed quantities)", async () => {
      asFinance();
      const b = await doc("in_invoice", "draft");
      expect((await route("DELETE", b._id)).status).toBe(400);
      expect(await Invoice.exists({ _id: b._id })).toBeTruthy();
    });

    it("a customer draft invoice can still be deleted", async () => {
      asFinance();
      const inv = await doc("out_invoice", "draft");
      expect((await route("DELETE", inv._id)).status).toBe(200);
      expect(await Invoice.exists({ _id: inv._id })).toBeNull();
    });
  });
});
