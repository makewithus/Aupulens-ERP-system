/**
 * P1-05: procurement integrity on a real disposable MongoDB (only auth is mocked). Skipped unless QA_RUN_DB_TESTS=1.
 * C-13 billedQty idempotent · C-14 cumulative matching · C-15 server-side match status · C-16 bills without a PO
 * can be approved · C-22 PO quantities not client-editable · C-12 PO numbering after a delete.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Customer from "@/models/sales/Customer";
import Product from "@/models/inventory/Product";
import Invoice from "@/models/finance/Invoice";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { runPOMatching } from "@/lib/accounting/matching";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-procurement";
const USER = new mongoose.Types.ObjectId().toString();
const PO_NAME = "PO/TEST/0001";
const params = (id: unknown) => ({ params: Promise.resolve({ id: String(id) }) });
const json = (body: object) => ({ method: "PATCH", body: JSON.stringify(body) });

let partnerId: mongoose.Types.ObjectId;
let productId: mongoose.Types.ObjectId;

async function po(extra: { receivedQty?: number } = {}) {
  return PurchaseOrder.create({
    tenantId: T, name: PO_NAME, partnerId, createdBy: USER,
    orderLines: [{ productId, name: "Widget", productQty: 5, receivedQty: extra.receivedQty ?? 0, priceUnit: 100, priceSubtotal: 500 }],
  });
}
async function bill(qty: number, extra: object = {}) {
  return Invoice.create({
    tenantId: T, name: `BILL-${new mongoose.Types.ObjectId()}`, partnerId, moveType: "in_invoice", state: "draft",
    poReference: PO_NAME, poMatchType: "2_way", invoiceDate: new Date(),
    invoiceLines: [{ productId, name: "Widget", quantity: qty, priceUnit: 100 }],
    amountUntaxed: qty * 100, amountTax: 0, amountTotal: qty * 100, amountResidual: qty * 100, ...extra,
  });
}
const billedQty = async () => (await PurchaseOrder.findOne({ tenantId: T, name: PO_NAME }).lean())!.orderLines[0].billedQty;

describe.skipIf(!run)("procurement matching and PO integrity (P1-05)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([Invoice.init(), PurchaseOrder.init()]);
    await applyStartingChart({ tenantId: T, createdBy: USER, rows: inStartingChart(["ind-as"]) });
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "admin" } } as any);
    partnerId = (await Customer.create({ tenantId: T, header: { name: "Supplier Co", displayName: "Supplier Co", is_company: true }, createdBy: new mongoose.Types.ObjectId() }))._id as any;
    productId = (await Product.create({ createdBy: USER, tenantId: T, header: { name: "Widget" }, tab_general_information: { type: "consu", default_code: "W-1", list_price: 150, standard_price: 100 } }))._id as any;
  }, 60_000);

  afterEach(async () => {
    await Promise.all([Invoice.deleteMany({ tenantId: T }), PurchaseOrder.deleteMany({ tenantId: T })]);
  });

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("C-13: re-running the match on the same bill doesn't add its quantity again", async () => {
    await po();
    const b = await bill(2);
    await runPOMatching(String(b._id), T);
    await runPOMatching(String(b._id), T);
    await runPOMatching(String(b._id), T);
    expect(await billedQty()).toBe(2);
    expect((await Invoice.findById(b._id))!.poMatchStatus).toBe("matched");
  });

  it("C-14: a second bill is checked against what earlier bills already billed (partial bills still match)", async () => {
    await po();
    const first = await bill(3);
    await runPOMatching(String(first._id), T);
    const partial = await bill(2);
    await runPOMatching(String(partial._id), T);
    expect((await Invoice.findById(partial._id))!.poMatchStatus).toBe("matched");
    expect(await billedQty()).toBe(5);

    const over = await bill(1);
    await runPOMatching(String(over._id), T);
    const overDoc = (await Invoice.findById(over._id))!;
    expect(overDoc.poMatchStatus).toBe("mismatch");
    expect(overDoc.discrepancyNotes).toContain("plus 5 already billed");
    expect(await billedQty()).toBe(5);
  });

  it("C-14: 3-way checks the cumulative billed quantity against what was received", async () => {
    await po({ receivedQty: 3 });
    const first = await bill(3, { poMatchType: "3_way" });
    await runPOMatching(String(first._id), T);
    expect((await Invoice.findById(first._id))!.poMatchStatus).toBe("matched");
    const second = await bill(1, { poMatchType: "3_way" });
    await runPOMatching(String(second._id), T);
    expect((await Invoice.findById(second._id))!.discrepancyNotes).toContain("exceeds received quantity (3)");
  });

  it("C-13: cancelled and deleted bills stop counting towards billedQty", async () => {
    await po();
    const keep = await bill(1);
    await runPOMatching(String(keep._id), T);
    const gone = await bill(2);
    await runPOMatching(String(gone._id), T);
    expect(await billedQty()).toBe(3);

    await Invoice.updateOne({ _id: keep._id }, { $set: { state: "cancelled" } });
    await runPOMatching(String(keep._id), T);
    expect(await billedQty()).toBe(2);

    const { DELETE } = await import("@/app/api/finance/bills/[id]/route");
    const res = await DELETE(makeRequest(`http://localhost/api/finance/bills/${gone._id}`, { method: "DELETE" }), params(gone._id));
    expect(res.status).toBe(200);
    expect(await billedQty()).toBe(0);
  });

  it("C-15: a client-sent 'matched' can't push an over-billed PO bill into approval", async () => {
    await po();
    const b = await bill(9);
    const { PATCH } = await import("@/app/api/finance/bills/[id]/route");
    const res = await PATCH(makeRequest(`http://localhost/api/finance/bills/${b._id}`, json({ poMatchStatus: "matched", state: "pending_approval" })), params(b._id));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("exceeds PO quantity");
    const after = (await Invoice.findById(b._id))!;
    expect(after.state).toBe("draft");
    expect(after.poMatchStatus).not.toBe("matched");
  });

  it("C-15: a PO bill the server matches still goes to approval with the existing button payload", async () => {
    await po();
    const b = await bill(5);
    const { PATCH } = await import("@/app/api/finance/bills/[id]/route");
    const res = await PATCH(makeRequest(`http://localhost/api/finance/bills/${b._id}`, json({ poMatchType: "2_way", poMatchStatus: "matched", state: "pending_approval" })), params(b._id));
    expect(res.status).toBe(200);
    const after = (await Invoice.findById(b._id))!;
    expect(after.state).toBe("pending_approval");
    expect(after.poMatchStatus).toBe("matched");
    expect(await billedQty()).toBe(5);
  });

  it("C-16: a bill without a PO can be sent for approval and then approved", async () => {
    const b = await bill(1, { poReference: undefined });
    const { PATCH } = await import("@/app/api/finance/bills/[id]/route");
    const send = await PATCH(makeRequest(`http://localhost/api/finance/bills/${b._id}`, json({ poMatchType: "2_way", poMatchStatus: "matched", state: "pending_approval" })), params(b._id));
    expect(send.status).toBe(200);
    expect((await Invoice.findById(b._id))!.poMatchStatus).toBe("matched");
    const approve = await PATCH(makeRequest(`http://localhost/api/finance/bills/${b._id}`, json({ state: "approved" })), params(b._id));
    expect(approve.status).toBe(200);
    expect((await Invoice.findById(b._id))!.state).toBe("posted");
  });

  describe("C-38: saving without a state change", () => {
    // What the bills screen sends: the whole populated bill from the list (`setFormData({ ...bill })`), edited.
    const screenPayload = async (id: unknown) =>
      JSON.parse(JSON.stringify(await Invoice.findById(id).populate("partnerId", "header.name contact_details.email").lean()));

    it("'Update Draft' on an existing draft saves the edit and keeps it a draft", async () => {
      const b = await bill(1, { poReference: undefined });
      const payload = await screenPayload(b._id);
      payload.invoiceLines[0].quantity = 4;
      payload.payment_reference = "edited";
      const { PATCH } = await import("@/app/api/finance/bills/[id]/route");
      const res = await PATCH(makeRequest(`http://localhost/api/finance/bills/${b._id}`, json(payload)), params(b._id));
      expect(res.status).toBe(200);
      const after = (await Invoice.findById(b._id))!;
      expect(after.state).toBe("draft");
      expect(after.invoiceLines[0].quantity).toBe(4);
      expect(String(after.partnerId)).toBe(String(partnerId));
    });

    it("'Mark Discrepancy' on a draft bill without a PO records the discrepancy", async () => {
      const b = await bill(1, { poReference: undefined });
      const { PATCH } = await import("@/app/api/finance/bills/[id]/route");
      const res = await PATCH(makeRequest(`http://localhost/api/finance/bills/${b._id}`, json({ poMatchStatus: "mismatch", manualReviewRequired: true, discrepancyNotes: "Short shipment" })), params(b._id));
      expect(res.status).toBe(200);
      const after = (await Invoice.findById(b._id))!;
      expect(after.state).toBe("draft");
      expect(after.poMatchStatus).toBe("mismatch");
      expect(after.discrepancyNotes).toBe("Short shipment");
    });

    it("real transitions are still validated (approved -> draft refused) and a same-state save doesn't bypass the PO gate", async () => {
      const { PATCH } = await import("@/app/api/finance/bills/[id]/route");
      const approved = await bill(1, { poReference: undefined, state: "approved", poMatchStatus: "matched" });
      const back = await PATCH(makeRequest(`http://localhost/api/finance/bills/${approved._id}`, json({ state: "draft" })), params(approved._id));
      expect(back.status).toBe(400);
      expect((await back.json()).error).toContain("Invalid state transition from approved to draft");

      await po();
      const over = await bill(9, { state: "pending_approval" });
      const resave = await PATCH(makeRequest(`http://localhost/api/finance/bills/${over._id}`, json({ state: "pending_approval" })), params(over._id));
      expect(resave.status).toBe(200);
      const approve = await PATCH(makeRequest(`http://localhost/api/finance/bills/${over._id}`, json({ state: "approved" })), params(over._id));
      expect(approve.status).toBe(400);
      expect((await Invoice.findById(over._id))!.state).toBe("pending_approval");
    });
  });

  it("C-22: PO PATCH can't set received or billed quantities, by line or by dotted path", async () => {
    const order = await po({ receivedQty: 2 });
    const { PATCH } = await import("@/app/api/finance/purchase-orders/[id]/route");
    const line = order.orderLines[0] as any;
    const res = await PATCH(
      makeRequest(`http://localhost/api/finance/purchase-orders/${order._id}`, json({
        orderLines: [{ _id: String(line._id), productId: String(productId), name: "Widget", productQty: 6, priceUnit: 100, receivedQty: 99, billedQty: 99 }],
        "orderLines.0.receivedQty": 77,
      })),
      params(order._id),
    );
    expect(res.status).toBe(200);
    const saved = (await PurchaseOrder.findById(order._id).lean())!.orderLines[0];
    expect(saved.productQty).toBe(6);
    expect(saved.receivedQty).toBe(2);
    expect(saved.billedQty).toBe(0);
  });

  it("C-12: creating a PO after deleting an earlier draft doesn't collide with an existing number", async () => {
    const { POST } = await import("@/app/api/finance/purchase-orders/route");
    const { DELETE } = await import("@/app/api/finance/purchase-orders/[id]/route");
    const create = () => POST(makeRequest("http://localhost/api/finance/purchase-orders", { method: "POST", body: JSON.stringify({ partnerId: String(partnerId), orderLines: [] }) }));
    const created = [];
    for (let i = 0; i < 3; i++) {
      const res = await create();
      expect(res.status).toBe(201);
      created.push((await res.json()).order);
    }
    const del = await DELETE(makeRequest(`http://localhost/api/finance/purchase-orders/${created[0]._id}`, { method: "DELETE" }), params(created[0]._id));
    expect(del.status).toBe(200);

    const res = await create();
    expect(res.status).toBe(201);
    const names = (await PurchaseOrder.find({ tenantId: T }).lean()).map((o) => o.name);
    expect(new Set(names).size).toBe(3);
  });

  it("C-12: deleting the latest PO never lets its number be issued again", async () => {
    const { POST } = await import("@/app/api/finance/purchase-orders/route");
    const { DELETE } = await import("@/app/api/finance/purchase-orders/[id]/route");
    const create = async () => (await (await POST(makeRequest("http://localhost/api/finance/purchase-orders", { method: "POST", body: JSON.stringify({ partnerId: String(partnerId), orderLines: [] }) }))).json()).order;
    await create();
    const latest = await create();
    expect((await DELETE(makeRequest(`http://localhost/api/finance/purchase-orders/${latest._id}`, { method: "DELETE" }), params(latest._id))).status).toBe(200);
    const next = await create();
    expect(next.name).not.toBe(latest.name);
  });

  it("C-12: concurrent PO creations all succeed with distinct numbers", async () => {
    const { POST } = await import("@/app/api/finance/purchase-orders/route");
    const before = await PurchaseOrder.countDocuments({ tenantId: T });
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        POST(makeRequest("http://localhost/api/finance/purchase-orders", { method: "POST", body: JSON.stringify({ partnerId: String(partnerId), orderLines: [] }) })),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(Array(6).fill(201));
    const names = (await PurchaseOrder.find({ tenantId: T }).lean()).map((o) => o.name);
    expect(names).toHaveLength(before + 6);
    expect(new Set(names).size).toBe(names.length);
  });
});
