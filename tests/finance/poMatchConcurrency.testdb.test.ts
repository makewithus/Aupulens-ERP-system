/**
 * C-39 (D-13): approving PO bills re-checks the match, saves the bill and writes the PO's billedQty in one transaction
 * that first writes the PO, so concurrent approvals on one PO can't both pass. Real disposable MongoDB that MUST be a
 * single-node replica set (transactions); only auth and the AI-runtime event emitter are mocked.
 * Skipped unless QA_RUN_DB_TESTS=1.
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
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import JournalEntry from "@/models/finance/JournalEntry";
import { ensureChartOfAccounts } from "@/lib/accounting/coa-seeder";
import { supportsTransactions } from "@/lib/accounting/financialTransaction";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-c39-po-match";
const USER = new mongoose.Types.ObjectId().toString();
const PO_NAME = "PO/C39/0001";

let partnerId: mongoose.Types.ObjectId;
let productId: mongoose.Types.ObjectId;

const createPO = () =>
  PurchaseOrder.create({
    tenantId: T, name: PO_NAME, partnerId, createdBy: USER,
    orderLines: [{ productId, name: "Widget", productQty: 5, receivedQty: 0, priceUnit: 100, priceSubtotal: 500 }],
  });
const draftBill = (qty: number) =>
  Invoice.create({
    tenantId: T, name: `BILL-${new mongoose.Types.ObjectId()}`, partnerId, moveType: "in_invoice", state: "draft",
    poReference: PO_NAME, poMatchType: "2_way", invoiceDate: new Date(), dueDate: new Date(Date.now() + 30 * 86_400_000),
    invoiceLines: [{ productId, name: "Widget", quantity: qty, priceUnit: 100, priceSubtotal: qty * 100 }],
    amountUntaxed: qty * 100, amountTax: 0, amountTotal: qty * 100, amountResidual: qty * 100, paymentState: "not_paid",
  });
const patchBill = async (id: unknown, body: object) => {
  const { PATCH } = await import("@/app/api/finance/bills/[id]/route");
  const req = makeRequest(`http://localhost/api/finance/bills/${id}`, { method: "PATCH", body: JSON.stringify(body) });
  return PATCH(req, { params: Promise.resolve({ id: String(id) }) });
};
const loadPO = async () => (await PurchaseOrder.findOne({ tenantId: T, name: PO_NAME }).lean()) as any;
const loadBill = async (id: unknown) => (await Invoice.findById(id).lean()) as any;

describe.skipIf(!run)("concurrent PO matching on approval (C-39)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(mongoose.connection.host).toMatch(/^(127\.0\.0\.1|localhost)$/);
    expect(supportsTransactions()).toBe(true); // these tests mean nothing on a standalone mongod
    await Promise.all([Invoice.init(), PurchaseOrder.init(), JournalEntry.init()]);
    await ensureChartOfAccounts(T, USER);
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "admin" } } as any);
    partnerId = (await Customer.create({ tenantId: T, header: { name: "Supplier Co", displayName: "Supplier Co", is_company: true }, createdBy: new mongoose.Types.ObjectId() }))._id as any;
    productId = (await Product.create({ createdBy: USER, tenantId: T, header: { name: "Widget" }, tab_general_information: { type: "consu", default_code: "W-C39", list_price: 150, standard_price: 100 } }))._id as any;
  }, 60_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "admin" } } as any);
    await Promise.all([Invoice.deleteMany({ tenantId: T }), PurchaseOrder.deleteMany({ tenantId: T }), JournalEntry.deleteMany({ tenantId: T })]);
  });

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("a matching bill is approved, marked matched, linked to the PO and counted in billedQty", async () => {
    await createPO();
    const b = await draftBill(2);
    const res = await patchBill(b._id, { state: "pending_approval" });
    expect(res.status).toBe(200);
    expect(await loadBill(b._id)).toMatchObject({ state: "pending_approval", poMatchStatus: "matched", manualReviewRequired: false });
    const po = await loadPO();
    expect(po.orderLines[0].billedQty).toBe(2);
    expect(po.invoiceIds.map(String)).toContain(String(b._id));
  });

  it("billedQty is the cumulative total of approved bills; a bill over the PO quantity is refused and changes nothing", async () => {
    await createPO();
    const first = await draftBill(3);
    const second = await draftBill(2);
    expect((await patchBill(first._id, { state: "pending_approval" })).status).toBe(200);
    expect((await patchBill(second._id, { state: "pending_approval" })).status).toBe(200);
    expect((await loadPO()).orderLines[0].billedQty).toBe(5);

    const over = await draftBill(1);
    const res = await patchBill(over._id, { state: "pending_approval" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("plus 5 already billed");
    expect((await loadBill(over._id)).state).toBe("draft");
    expect((await loadPO()).orderLines[0].billedQty).toBe(5);
  });

  it("concurrent approvals that together exceed the PO: exactly one succeeds", async () => {
    await createPO();
    const bills = await Promise.all([draftBill(3), draftBill(3), draftBill(3)]);
    const results = await Promise.all(bills.map((b) => patchBill(b._id, { state: "pending_approval" })));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 400, 400]);

    const after = await Promise.all(bills.map((b) => loadBill(b._id)));
    const approved = after.filter((b) => b.state === "pending_approval");
    expect(approved).toHaveLength(1);
    expect(approved[0].poMatchStatus).toBe("matched");
    expect(after.filter((b) => b.poMatchStatus === "matched")).toHaveLength(1);
    expect(after.filter((b) => b.state === "draft")).toHaveLength(2);
    const po = await loadPO();
    expect(po.orderLines[0].billedQty).toBe(3);
    expect(po.invoiceIds.map(String)).toEqual([String(approved[0]._id)]);
  });

  it("concurrent approvals that fit the PO together both succeed (the retry re-evaluates, it doesn't just refuse)", async () => {
    await createPO();
    const [a, b] = await Promise.all([draftBill(3), draftBill(2)]);
    const results = await Promise.all([patchBill(a._id, { state: "pending_approval" }), patchBill(b._id, { state: "pending_approval" })]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect((await loadPO()).orderLines[0].billedQty).toBe(5);
    expect((await loadBill(a._id)).poMatchStatus).toBe("matched");
    expect((await loadBill(b._id)).poMatchStatus).toBe("matched");
  });

  it("a failure while writing the PO rolls back the whole approval (no partial bill or PO state)", async () => {
    await createPO();
    const b = await draftBill(2);
    const poBefore = await loadPO();
    vi.spyOn(PurchaseOrder.prototype, "save").mockRejectedValueOnce(new Error("simulated PO write failure"));
    const res = await patchBill(b._id, { state: "pending_approval" });
    expect(res.status).toBe(500);
    const billAfter = await loadBill(b._id);
    expect(billAfter.state).toBe("draft");
    expect(billAfter.poMatchStatus).not.toBe("matched");
    const poAfter = await loadPO();
    expect(poAfter.orderLines[0].billedQty).toBe(0);
    expect(poAfter.invoiceIds ?? []).toHaveLength(0);
    expect(+poAfter.updatedAt).toBe(+poBefore.updatedAt);
  });

  it("the full approval path still works: pending approval, approved, posted (one bill journal)", async () => {
    await createPO();
    const b = await draftBill(2);
    expect((await patchBill(b._id, { state: "pending_approval" })).status).toBe(200);
    expect((await patchBill(b._id, { state: "approved" })).status).toBe(200);
    expect((await patchBill(b._id, { state: "posted" })).status).toBe(200);
    const posted = await loadBill(b._id);
    expect(posted).toMatchObject({ state: "posted", poMatchStatus: "matched" });
    const journals = await JournalEntry.find({ tenantId: T, "lineIds.sourceId": b._id }).lean();
    expect(journals.map((j: any) => String(j._id))).toEqual([String(posted.journalId)]);
    expect((await loadPO()).orderLines[0].billedQty).toBe(2);
  });
});
