/**
 * F50 / COR-22: a production order run from the screens (old route) in a new company uses the kernel stock engine and
 * books raw material -> work in progress -> finished goods. Real routes; only auth is mocked.
 * DB: disposable local replica set only (QA_DISPOSABLE_MONGO_PORT=27183 QA_RUN_DB_TESTS=1).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";

let activeUser: { id: string; tenantId: string; role: string; name: string; email: string };
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: activeUser })) }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));
process.env.ENCRYPTION_KEY ??= "MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDE=";

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Organization from "@/models/admin/Organization";
import Vendor from "@/models/admin/Vendor";
import User from "@/models/auth/User";
import JournalEntry from "@/models/finance/JournalEntry";
import Product from "@/models/inventory/Product";
import Stock from "@/models/inventory/Stock";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import ValuationLayer from "@/models/inventory/ValuationLayer";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import Customer from "@/models/sales/Customer";
import { ensureDefaultPostingRules } from "@/lib/accounting/seedPostingRules";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { checkExtendedInvariants, checkInv5, checkLedgerInvariants } from "@/lib/accounting/invariants";
import { POST as registerRoute } from "@/app/api/auth/register/route";
import { POST as createTransfer } from "@/app/api/inventory/operations/transfers/route";
import { PATCH as patchTransfer } from "@/app/api/inventory/operations/transfers/[id]/route";
import { POST as createOrder } from "@/app/api/inventory/operations/manufacturing/route";
import { DELETE as deleteOrder, GET as getOrder, PATCH as patchOrder } from "@/app/api/inventory/operations/manufacturing/[id]/route";
import { GET as stockLevels } from "@/app/api/inventory/stock/levels/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const RUN = Date.now().toString(36);
const req = (body: unknown, method = "PATCH") =>
  new NextRequest("http://localhost/api/x", { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const params = (id: unknown) => ({ params: Promise.resolve({ id: String(id) }) });
const read = async (res: Response) => ({ status: res.status, json: await res.json() });
const advance = async (id: unknown, productionStatus: string, extra: object = {}) => read(await patchOrder(req({ productionStatus, ...extra }), params(id)));

/** Net debit in rupees of a role's account over posted journals. */
async function balance(T: string, role: Parameters<typeof getRoleAccount>[1]) {
  const accountId = (await getRoleAccount(T, role))._id;
  const [row] = await JournalEntry.aggregate([
    { $match: { tenantId: T, status: "posted" } }, { $unwind: "$lineIds" }, { $match: { "lineIds.accountId": accountId } },
    { $group: { _id: null, n: { $sum: { $subtract: ["$lineIds.debit", "$lineIds.credit"] } } } },
  ]);
  return Math.round((row?.n ?? 0) * 100) / 100 + 0;
}

async function company(tag: string, coaAdditions: string[]) {
  const T = `f50-${tag}-${RUN}`;
  const res = await registerRoute(req({
    name: "Owner", email: `owner@${T}.test`, phone: "9876543210", password: "password123", companyName: T, subdomain: T, state: "Karnataka", coaAdditions,
  }, "POST"));
  expect(res.status, await res.clone().text()).toBe(201);
  await Organization.updateOne({ subdomain: T }, { $set: { "settings.ledger.guardMode": "enforce" } });
  const owner = await User.findOne({ tenantId: T }).lean<any>();
  activeUser = { id: String(owner._id), tenantId: T, role: "admin", name: "Owner", email: owner.email };
  const product = (name: string) =>
    Product.create({ tenantId: T, header: { name }, tab_general_information: { type: "consu", standard_price: 100, default_code: name }, createdBy: owner._id } as any);
  const [rm, fg] = [await product("RM"), await product("FG")];
  const vendor = await Vendor.create({ tenantId: T, name: "Supplier", category: "stock" });
  const buyer = await Customer.create({ tenantId: T, header: { name: "Buyer", is_company: true }, createdBy: owner._id } as any);

  const transfer = async (operationType: string, partnerId: unknown, productId: unknown, qty: number, unitCostMinor?: number) => {
    const made = await read(await createTransfer(req({
      header: { operationType, partnerId: String(partnerId) },
      operations_tab: [{ productId: String(productId), demand: qty, done: qty, ...(unitCostMinor ? { unitCostMinor } : {}) }],
    }, "POST")));
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    return read(await patchTransfer(req({ status: "posted" }), params(made.json.transfer._id)));
  };
  const receive = async (productId: unknown, qty: number, unitCostMinor: number) =>
    expect(await transfer("incoming", vendor._id, productId, qty, unitCostMinor)).toMatchObject({ status: 200 });
  const order = async (quantity: number, toConsume: number) => {
    const made = await read(await createOrder(req({
      header: { name: "", productId: String(fg._id), quantity, scheduledDate: new Date(), responsibleId: String(owner._id) },
      components_tab: [{ productId: String(rm._id), toConsume, consumed: 0 }],
      miscellaneous: {}, status: "draft", productionStatus: "demand_forecast",
    }, "POST")));
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    return made.json.order._id as string;
  };
  const toReserved = async (id: string) => {
    for (const stage of ["production_order", "material_reserved"]) expect(await advance(id, stage)).toMatchObject({ status: 200 });
  };
  return { T, rm, fg, buyer, receive, order, toReserved, deliver: (qty: number) => transfer("outgoing", buyer._id, fg._id, qty) };
}

const layers = async (T: string, itemId: unknown) => {
  const rows = await ValuationLayer.find({ tenantId: T, itemId }).lean<any[]>();
  return { qty: rows.reduce((s, l) => s + l.qtyRemaining, 0), valueMinor: rows.reduce((s, l) => s + l.valueRemainingMinor, 0) };
};

describe.skipIf(!run)("F50: production orders in a new company", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([Organization.init(), User.init(), JournalEntry.init(), Product.init(), Stock.init(), StockLedgerMove.init(), ValuationLayer.init(), ManufacturingOrder.init()]);
    await ensureDefaultPostingRules();
  }, 120_000);
  afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); }, 60_000);

  // The three charts a new company can pick: separate accounts, and the two where some stock roles share one account.
  for (const packs of [["trading", "manufacturing"], ["manufacturing"], ["trading"]]) {
    it(`runs material -> WIP -> finished goods -> delivery on the ${packs.join("+")} chart`, async () => {
      const c = await company(packs.map((p) => p[0]).join(""), packs);
      const { T, rm, fg } = c;
      const separateWip = packs.includes("manufacturing");
      await c.receive(rm._id, 10, 10_000);
      const levels = await read(await stockLevels(new NextRequest(`http://localhost/api/x?productIds=${rm._id}`)));
      expect(levels.json.levels[String(rm._id)]).toBe(10);

      const id = await c.order(2, 4);
      await c.toReserved(id);
      const issued = await advance(id, "material_issued");
      expect(issued.status, JSON.stringify(issued.json)).toBe(200);
      expect(issued.json.order.productionStatus).toBe("material_issued");
      expect(await layers(T, rm._id)).toEqual({ qty: 6, valueMinor: 60_000 });
      if (separateWip) expect(await balance(T, "wip_inventory")).toBe(400);
      expect(await balance(T, "inventory")).toBe(separateWip ? 600 : 1000);
      expect((await checkExtendedInvariants(T)).inv8).toMatchObject({ ok: true, diffMinor: 0 });

      // Material is on the shop floor: cancelling or deleting would strand its cost in WIP.
      expect(await advance(id, "cancelled")).toMatchObject({ status: 409 });
      expect(await read(await deleteOrder(req({}, "DELETE"), params(id)))).toMatchObject({ status: 409 });

      // The edit form sends the whole order back: stale costs, issue stamps and components must not be stored.
      const form = (await read(await getOrder(req({}), params(id)))).json.order;
      const edit = await read(await patchOrder(req({ ...form, costing: { materialMinor: 1 }, materialIssue: {}, components_tab: [], miscellaneous: { notes: "edited" } }), params(id)));
      expect(edit.status, JSON.stringify(edit.json)).toBe(200);
      expect(await ManufacturingOrder.findById(id).lean<any>()).toMatchObject({ costing: { materialMinor: 40_000 }, miscellaneous: { notes: "edited" }, components_tab: [{ toConsume: 4, consumed: 4 }] });

      for (const stage of ["in_production", "qc_pending", "qc_passed"]) expect(await advance(id, stage)).toMatchObject({ status: 200 });
      const finished = await advance(id, "finished");
      expect(finished.status, JSON.stringify(finished.json)).toBe(200);
      expect(finished.json.order).toMatchObject({ productionStatus: "finished", status: "closed", costing: { wipBalanceMinor: 0, fgCompletedMinor: 40_000 } });
      expect(await layers(T, fg._id)).toEqual({ qty: 2, valueMinor: 40_000 });
      if (separateWip) expect(await balance(T, "wip_inventory")).toBe(0);
      if (packs.length === 2) expect(await balance(T, "finished_goods")).toBe(400);

      const out = await c.deliver(2);
      expect(out.status, JSON.stringify(out.json)).toBe(200);
      expect(await balance(T, "cogs")).toBe(400);
      expect(await balance(T, "inventory")).toBe(600);
      if (packs.length === 2) expect(await balance(T, "finished_goods")).toBe(0);
      expect(await layers(T, fg._id)).toEqual({ qty: 0, valueMinor: 0 });

      expect(await Stock.countDocuments({ tenantId: T })).toBe(0);
      expect((await checkExtendedInvariants(T)).inv8).toMatchObject({ ok: true, diffMinor: 0 });
      expect((await checkLedgerInvariants(T)).ok).toBe(true);
      expect((await checkInv5(T, { modules: ["manufacturing"] })).modules.manufacturing).toEqual({ documents: 1, missing: [] });
    }, 90_000);
  }

  it("refuses a shortage without changing the order, and two clicks on Issue move stock once", async () => {
    const c = await company("race", ["trading", "manufacturing"]);
    await c.receive(c.rm._id, 5, 10_000);
    const big = await c.order(1, 50);
    await c.toReserved(big);
    const short = await advance(big, "material_issued");
    expect([400, 422]).toContain(short.status);
    expect(await ManufacturingOrder.findById(big).lean<any>()).toMatchObject({ productionStatus: "material_reserved" });
    expect(await layers(c.T, c.rm._id)).toEqual({ qty: 5, valueMinor: 50_000 });
    expect(await advance(big, "cancelled")).toMatchObject({ status: 200 });

    const id = await c.order(1, 2);
    await c.toReserved(id);
    const clicks = await Promise.all([advance(id, "material_issued"), advance(id, "material_issued")]);
    expect(clicks.filter((r) => r.status === 200)).toHaveLength(1);
    expect(await layers(c.T, c.rm._id)).toEqual({ qty: 3, valueMinor: 30_000 });
    expect(await balance(c.T, "wip_inventory")).toBe(200);
  }, 90_000);

  it("finishes an order whose material left the old stock table on the old path", async () => {
    const c = await company("half", ["trading", "manufacturing"]);
    const mo = await ManufacturingOrder.create({
      tenantId: c.T, header: { name: "OLD-1", productId: c.fg._id, quantity: 1 }, components_tab: [{ productId: c.rm._id, toConsume: 2, consumed: 0 }],
      productionStatus: "qc_passed", materialIssue: { issuedAt: new Date() },
    } as any);
    expect(await advance(mo._id, "finished")).toMatchObject({ status: 200 });
    expect(await StockLedgerMove.countDocuments({ tenantId: c.T })).toBe(0);
    expect(await Stock.countDocuments({ tenantId: c.T, type: "in" })).toBe(1);
  }, 60_000);
});
