/**
 * COR-25: purchase forms list vendors, and a document made with one gives its name back. COR-26: the Buy Workspace runs a
 * purchase from requisition to order. Real routes; only auth is mocked, and `fetch` leads to the real route handlers.
 * DB: disposable local replica set only (QA_DISPOSABLE_MONGO_PORT=27183 QA_RUN_DB_TESTS=1).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

let user: { id: string; tenantId: string; role: string; name: string };
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user })) }));

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Vendor from "@/models/admin/Vendor";
import Invoice from "@/models/finance/Invoice";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import PurchaseRequisition from "@/models/purchase/PurchaseRequisition";
import PurchaseRfq from "@/models/purchase/PurchaseRfq";
import Customer from "@/models/sales/Customer";
import { GET as listPos, POST as createPo } from "@/app/api/finance/purchase-orders/route";
import { GET as listBills, POST as createBill } from "@/app/api/finance/bills/route";
import { GET as listReceipts, POST as createReceipt } from "@/app/api/inventory/operations/transfers/route";
import { POST as createDoc } from "@/app/api/v2/docs/[type]/route";
import { POST as runAction } from "@/app/api/v2/docs/[type]/[id]/actions/[action]/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const RUN = Date.now().toString(36);
const T = `t-cor26-${RUN}`;
const OTHER = `t-cor26-other-${RUN}`;
const oid = () => new mongoose.Types.ObjectId().toString();
const [BUYER, BOSS] = [oid(), oid()];
const as = (role: string, id = BUYER, tenantId = T) => (user = { id, tenantId, role, name: "U" });
const req = (body?: unknown, url = "http://localhost/x", headers: Record<string, string> = {}) =>
  new NextRequest(url, body === undefined ? { headers } : { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
const read = async (res: Response) => ({ status: res.status, json: await res.json() });
const create = async (type: string, body: unknown) => read(await createDoc(req(body), { params: Promise.resolve({ type }) }));

// Loaded inside the tests, so on the code before the fix each case fails for its own reason.
const client = () => import("@/lib/purchase/buyClient");
const vendorsRoute = async () => read(await (await import("@/app/api/v2/purchase/vendors/route")).GET(req() as any, { params: Promise.resolve({}) } as any));

let vendor: string, billedContact: string, salesCustomer: string, otherVendor: string;

describe.skipIf(!run)("COR-25 and COR-26", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([Vendor, Customer, Invoice, PurchaseOrder, PurchaseRequisition, PurchaseRfq].map((m: any) => m.init()));
    vendor = String((await Vendor.create({ tenantId: T, name: "Deccan Steel", category: "Raw material" }))._id);
    otherVendor = String((await Vendor.create({ tenantId: OTHER, name: "Another company's vendor", category: "x" }))._id);
    billedContact = String((await Customer.create({ tenantId: T, header: { name: "Billed Contact" }, createdBy: BUYER }))._id);
    salesCustomer = String((await Customer.create({ tenantId: T, header: { name: "Only A Customer" }, createdBy: BUYER }))._id);
    await Invoice.collection.insertOne({ tenantId: T, name: "OLD-BILL", moveType: "in_invoice", partnerId: new mongoose.Types.ObjectId(billedContact) } as any);
    vi.stubGlobal("fetch", async (url: string, init: any = {}) => {
      const [, , , , type, id, , action] = url.split("/");
      const request = new NextRequest(`http://localhost${url}`, init);
      return action ? runAction(request, { params: Promise.resolve({ type, id, action }) }) : createDoc(request, { params: Promise.resolve({ type }) });
    });
  }, 120_000);
  beforeEach(() => as("procurement"));
  afterAll(async () => {
    vi.unstubAllGlobals();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }, 60_000);

  it("lists this company's vendors, not its customers or another company's vendors, to the roles that fill the forms", async () => {
    for (const role of ["finance", "inventory", "procurement"]) {
      as(role);
      const { status, json } = await vendorsRoute();
      expect(status).toBe(200);
      expect(json.items.map((v: any) => v.header.name)).toEqual(["Billed Contact", "Deccan Steel"]);
    }
    as("sales");
    expect((await vendorsRoute()).status).toBe(403);
  });

  it("an order, a bill and a receipt for a vendor show its name, and another company's vendor is refused", async () => {
    as("admin");
    const po = (partnerId: string) => createPo(req({ partnerId, orderLines: [{ productId: oid(), name: "Rod", productQty: 2, priceUnit: 100 }] }));
    const bill = (partnerId: string) => createBill(req({ partnerId, invoiceDate: "2026-11-10", invoiceLines: [{ name: "Rod", quantity: 2, priceUnit: 100, priceSubtotal: 200 }], amountTotal: 200 }));
    const receipt = (partnerId: string) => createReceipt(req({ header: { operationType: "incoming", partnerId }, operations_tab: [] }));
    for (const make of [po, bill, receipt]) {
      const made = await read(await make(vendor));
      expect(made.status, JSON.stringify(made.json)).toBeLessThan(300);
      expect((await make(otherVendor)).status).toBe(400);
    }
    const orders = (await read(await listPos(req() as any))).json;
    expect((orders.orders ?? orders.items)[0].partnerId?.header?.name).toBe("Deccan Steel");
    const bills = (await read(await listBills(req() as any))).json;
    expect((bills.bills ?? bills.items).some((b: any) => b.partnerId?.header?.name === "Deccan Steel")).toBe(true);
    const receipts = (await read(await listReceipts(req() as any))).json;
    expect((receipts.transfers ?? receipts.items)[0].header.partnerId?.header?.name).toBe("Deccan Steel");

    const refused = await read(await receipt(salesCustomer));
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.status).toBeLessThan(500);
    expect(refused.json.error).toMatch(/vendor/i);
  });

  it("requisition to order: submit, a second person approves, quotes, award, and never two orders", async () => {
    const { createBuyDoc, runDocAction } = await client();
    const line = { description: "Steel rod", qty: 10, estUnitPriceMinor: 100_00 };
    const made = await createBuyDoc("purchase.requisition", { lines: [line], requestedBy: { kind: "user", id: BOSS }, createdBy: BOSS, orderedPoIds: [oid()] });
    expect(made.requestedBy.id).toBe(BUYER); // a forged requester would get round the second-person rule
    expect(String(made.createdBy)).toBe(BUYER);
    expect(made.orderedPoIds).toEqual([]);

    // The page used to send the key in the body.
    const old = await read(await runAction(req({ idempotencyKey: "k" }), { params: Promise.resolve({ type: "purchase.requisition", id: made._id, action: "submit" }) }));
    expect(old.status).toBe(400);
    const submitted = await runDocAction("purchase.requisition", made, "submit");
    expect(submitted.state).toBe("submitted");
    expect((await runDocAction("purchase.requisition", made, "submit")).state).toBe("submitted"); // a double click

    as("admin");
    await expect(runDocAction("purchase.requisition", submitted, "approve")).rejects.toThrow(/self-approve/);
    as("procurement", BOSS);
    await expect(runDocAction("purchase.requisition", submitted, "approve")).rejects.toThrow(/not permitted/);
    as("finance", BOSS);
    const approved = await runDocAction("purchase.requisition", submitted, "approve");

    as("procurement");
    const ask = () => createBuyDoc("purchase.rfq", {
      requisitionIds: [approved._id], invitedPartyIds: [vendor, billedContact],
      lines: [{ description: "Steel rod", qty: 10, requisitionLineId: approved.lines[0]._id }],
      replies: [{ partyId: vendor, lines: [] }], awardedPartyId: vendor, poId: oid(),
    });
    const [rfq, second] = [await ask(), await ask()];
    expect(rfq.replies).toEqual([]);
    expect(rfq.awardedPartyId).toBeUndefined();

    const quoteAndAward = async (doc: any) => {
      const sent = await runDocAction("purchase.rfq", doc, "send");
      await expect(runDocAction("purchase.rfq", sent, "record_reply", { partyId: vendor, lines: [{ lineRef: oid(), unitPriceMinor: 1 }] }, oid())).rejects.toThrow(/quoted price/);
      await expect(runDocAction("purchase.rfq", sent, "record_reply", { partyId: otherVendor, lines: [{ lineRef: doc.lines[0]._id, unitPriceMinor: 1 }] }, oid())).rejects.toThrow(/not found/);
      const quoted = await runDocAction("purchase.rfq", sent, "record_reply", { partyId: vendor, lines: [{ lineRef: doc.lines[0]._id, unitPriceMinor: 95_50, leadTimeDays: 4 }] }, oid());
      return runDocAction("purchase.rfq", quoted, "award", { partyId: vendor });
    };
    const awarded = await quoteAndAward(rfq);
    const po = await PurchaseOrder.findOne({ _id: awarded.poId, tenantId: T }).lean<any>();
    expect([po.status, String(po.partnerId), po.totals.taxableMinor]).toEqual(["draft", vendor, 955_00]);
    expect((await PurchaseRequisition.findById(approved._id).lean<any>()).state).toBe("ordered");

    const before = await PurchaseOrder.countDocuments({ tenantId: T });
    await expect(quoteAndAward(second)).rejects.toThrow(/already ordered/);
    expect(await PurchaseOrder.countDocuments({ tenantId: T })).toBe(before);
  });

  it("refuses the wrong role, another company's records and bad amounts with a real reason", async () => {
    const line = { description: "Rod", qty: 1 };
    as("auditor");
    expect((await create("purchase.requisition", { lines: [line] })).status).toBe(403);
    as("sales");
    expect((await create("purchase.rfq", { lines: [line] })).status).toBe(403);

    as("procurement", BUYER, OTHER);
    const foreign = await create("purchase.requisition", { lines: [line] });
    expect(foreign.status).toBe(201);
    as("procurement");
    const bad: Array<[string, Record<string, unknown>]> = [
      ["purchase.rfq", { lines: [line], requisitionIds: [foreign.json.doc._id] }],
      ["purchase.rfq", { lines: [line], invitedPartyIds: [otherVendor] }],
      ["purchase.rfq", { lines: [line], invitedPartyIds: [salesCustomer] }],
      ["purchase.requisition", { lines: [] }],
      ["purchase.requisition", { lines: [{ ...line, qty: 0 }] }],
      ["purchase.requisition", { lines: [{ ...line, itemId: oid() }] }],
      ["purchase.requisition", { lines: [{ ...line, estUnitPriceMinor: 10.5 }] }],
    ];
    for (const [type, body] of bad) {
      const { status, json } = await create(type, body);
      expect(status, JSON.stringify(body)).toBe(422);
      expect(json.error).toBeTruthy();
    }
  });
});
