/**
 * §61.14 review, Batch 2B (S2 #17-#20, S3, COR-24, 2A follow-ups). Real routes and services; only auth is mocked.
 * DB: disposable local replica set only (QA_DISPOSABLE_MONGO_PORT=27183 QA_RUN_DB_TESTS=1).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

let activeUser: { id: string; tenantId: string; role: string; name: string; email: string };
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: activeUser })) }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import Organization from "@/models/admin/Organization";
import Customer from "@/models/sales/Customer";
import Product from "@/models/inventory/Product";
import Stock from "@/models/inventory/Stock";
import StockMove from "@/models/inventory/StockMove";
import StockTransfer from "@/models/inventory/StockTransfer";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { stockPositions } from "@/lib/export/tenantData";
import { OPERATIONAL } from "@/lib/analytics/metrics/operational";
import { GET as listTransfers, POST as createTransfer } from "@/app/api/inventory/operations/transfers/route";
import { DELETE as deleteTransfer, GET as getTransfer, PATCH as patchTransfer } from "@/app/api/inventory/operations/transfers/[id]/route";
import { DELETE as deleteOrder, PATCH as patchOrder } from "@/app/api/inventory/operations/manufacturing/[id]/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const MAKER = new mongoose.Types.ObjectId().toString();
const RUN = Date.now().toString(36);

const as = (tenantId: string, id = MAKER, role = "finance") => {
  activeUser = { id, tenantId, role, name: "U", email: "u@example.test" };
};

/** A new company on the India starting chart, with its own tenant id. */
async function freshTenant(tag: string, packs: Parameters<typeof inStartingChart>[0] = ["trading"], settings: object = {}) {
  const T = `t-s2b-${tag}-${RUN}`;
  await Organization.create({ name: T, subdomain: T, ownerUserId: MAKER, settings } as any);
  await applyStartingChart({ tenantId: T, createdBy: MAKER, rows: inStartingChart(packs) });
  as(T);
  return T;
}
const req = (body: unknown, method = "PATCH") =>
  new Request("http://localhost/api/x", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) as any;
const get = (query = "") => Object.assign(new Request(`http://localhost/api/x?${query}`), { nextUrl: new URL(`http://localhost/api/x?${query}`) }) as any;
const read = async (res: Response) => ({ status: res.status, json: await res.json() });
const params = (id: unknown) => ({ params: Promise.resolve({ id: String(id) }) });
/** Net debit (rupees) of an account over posted journals. */
async function balance(T: string, accountId: unknown) {
  const rows = await JournalEntry.aggregate([
    { $match: { tenantId: T, status: "posted" } }, { $unwind: "$lineIds" }, { $match: { "lineIds.accountId": accountId } },
    { $group: { _id: null, n: { $sum: { $subtract: ["$lineIds.debit", "$lineIds.credit"] } } } },
  ]);
  return Number((rows[0]?.n ?? 0).toFixed(2)) + 0; // no -0
}
const roleBalance = async (T: string, role: Parameters<typeof getRoleAccount>[1]) => balance(T, (await getRoleAccount(T, role))._id);

const product = (T: string, name: string, price: number) =>
  Product.create({ tenantId: T, header: { name }, tab_general_information: { type: "consu", default_code: name, standard_price: price }, createdBy: MAKER } as any);
const move = async (id: unknown, body: object) => read(await patchTransfer(req(body), params(id)));
/** An approved receipt, ready to post. */
const receipt = (T: string, productId: unknown, qty: number, over: object = {}) =>
  StockTransfer.create({
    tenantId: T, header: { name: `WH/IN/${new mongoose.Types.ObjectId()}`, operationType: "incoming" }, status: "approved", qcStatus: "passed",
    operations_tab: [{ productId, demand: qty, done: qty }], ...over,
  } as any);
const today = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const chartStock = async (T: string) => (await OPERATIONAL["inv.stock_value"]!.load({ tenantId: T, from: "2020-01-01", to: today() } as any)).reduce((s, r) => s + r.n, 0);

describe.skipIf(!run)("§61.14 Batch 2B (DB)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([Organization.init(), Account.init(), JournalEntry.init(), StockMove.init(), Stock.init(), StockTransfer.init()]);
  }, 120_000);
  afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); }, 60_000);

  describe("S2 #17-#20: inventory and manufacturing", () => {
    const order = (T: string, fg: unknown, rm: unknown, over: object = {}) =>
      ManufacturingOrder.create({ tenantId: T, header: { name: `MO-${new mongoose.Types.ObjectId()}`, productId: fg, quantity: 1 }, components_tab: [{ productId: rm, toConsume: 2, consumed: 2 }], productionStatus: "qc_passed", ...over } as any);
    const finish = async (id: unknown) => read(await patchOrder(req({ productionStatus: "finished" }), params(id)));

    for (const [tag, packs] of [["one", ["manufacturing"]], ["two", ["trading", "manufacturing"]]] as const) {
      it(`#17, #18: finishing works with ${tag} stock account(s), and stock value still equals the ledger`, async () => {
        const T = await freshTenant(`mfg-${tag}`, [...packs]);
        const same = String((await getRoleAccount(T, "inventory"))._id) === String((await getRoleAccount(T, "finished_goods"))._id);
        expect(same).toBe(tag === "one");
        const [rm, fg] = [await product(T, "RM", 100), await product(T, "FG", 0)];
        expect(await move((await receipt(T, rm._id, 10))._id, { status: "posted" })).toMatchObject({ status: 200 });
        expect((await StockMove.findOne({ tenantId: T }).lean<any>()).moveStatus).toBe("accounting_created");
        const mo = await order(T, fg._id, rm._id);
        expect(await finish(mo._id)).toMatchObject({ status: 200 });
        expect(await JournalEntry.countDocuments({ tenantId: T, origin: "manufacturing" })).toBe(same ? 0 : 1);

        const ledger = (await roleBalance(T, "inventory")) + (same ? 0 : await roleBalance(T, "finished_goods"));
        expect(ledger).toBe(1000);
        expect(await chartStock(T)).toBe(100_000);
        const positions = await stockPositions(T);
        expect(Object.fromEntries(positions.map((p) => [p.item, p.valueMinor]))).toEqual({ RM: 80_000, FG: 20_000 });

        expect(await read(await deleteOrder(req({}, "DELETE"), params(mo._id)))).toMatchObject({ status: 409 });
        const issued = await order(T, fg._id, rm._id, { productionStatus: "material_issued", materialIssue: { issuedAt: new Date() } });
        expect(await read(await deleteOrder(req({}, "DELETE"), params(issued._id)))).toMatchObject({ status: 409 });
        const fresh = await order(T, fg._id, rm._id, { productionStatus: "demand_forecast" });
        expect(await read(await deleteOrder(req({}, "DELETE"), params(fresh._id)))).toMatchObject({ status: 200 });
      }, 60_000);
    }

    it("#20: two requests for the same step move stock once; a posted transfer can't be deleted", async () => {
      const T = await freshTenant("claim");
      const rm = await product(T, "RM", 100);
      const inward = await receipt(T, rm._id, 10);
      const posted = await Promise.all([move(inward._id, { status: "posted" }), move(inward._id, { status: "posted" })]);
      expect(posted.filter((r) => r.status === 200)).toHaveLength(1);
      expect([400, 409]).toContain(posted.find((r) => r.status !== 200)!.status);
      expect(await Stock.countDocuments({ tenantId: T, type: "in" })).toBe(1);
      expect(await roleBalance(T, "inventory")).toBe(1000);

      const out = await StockTransfer.create({ tenantId: T, header: { name: `WH/OUT/${RUN}`, operationType: "outgoing" }, status: "draft", operations_tab: [{ productId: rm._id, demand: 3, done: 3 }] } as any);
      const reserved = await Promise.all([1, 2, 3].map(() => move(out._id, { status: "pending_approval" })));
      expect(reserved.filter((r) => r.status === 200)).toHaveLength(1);
      expect(await Stock.countDocuments({ tenantId: T, isReserved: true })).toBe(1);
      const after = await StockTransfer.findById(out._id).lean<any>();
      expect(after.chatter).toHaveLength(1);

      expect(await read(await deleteTransfer(req({}, "DELETE"), params(inward._id)))).toMatchObject({ status: 409 });
      expect(await StockTransfer.exists({ _id: inward._id })).toBeTruthy();
      expect(await read(await deleteTransfer(req({}, "DELETE"), params(out._id)))).toMatchObject({ status: 200 });
    }, 60_000);

    it("#19: kernel transfers come back in the old shape, are listed, and refuse what the kernel can't store", async () => {
      const T = await freshTenant("kern", ["trading"], { kernel: { inventory: { enabled: true } } });
      as(T, MAKER, "inventory");
      const rm = await product(T, "RM", 100);
      const old = await receipt(T, rm._id, 1, { legacy: true });
      const make = async (operationType: string) =>
        read(await createTransfer(req({ header: { operationType, sourceDocument: "PO-9" }, operations_tab: [{ productId: String(rm._id), demand: 5, done: 5 }] }, "POST")));
      const created = await make("incoming");
      expect(created.status).toBe(201);
      const id = created.json.transfer._id;
      expect(created.json.transfer).toMatchObject({ status: "draft", state: "draft", tenantId: T, header: { operationType: "incoming", sourceDocument: "PO-9" }, operations_tab: [{ demand: 5, done: 5, productId: { header: { name: "RM" } } }] });
      expect(created.json.transfer.header.name).toBeTruthy();

      const list = await read(await listTransfers(get("type=incoming&page=1&limit=1")));
      expect(list.json).toMatchObject({ total: 2, totalPages: 2 });
      expect(list.json.transfers.map((t: any) => t._id)).toEqual([String(id)]);
      expect((await read(await listTransfers(get("type=incoming&page=2&limit=1")))).json.transfers.map((t: any) => t._id)).toEqual([String(old._id)]);
      expect((await read(await listTransfers(get("type=incoming&status=draft")))).json.transfers).toHaveLength(1);
      expect((await read(await listTransfers(get("type=outgoing")))).json.transfers).toHaveLength(0);
      expect((await read(await getTransfer(get(), params(id)))).json.transfer.header.operationType).toBe("incoming");

      for (const body of [{ qcStatus: "passed" }, { pickStatus: "picked" }, { packStatus: "packed" }])
        expect(await move(id, body)).toMatchObject({ status: 422, json: { code: "KERNEL_UPDATE_NOT_SUPPORTED" } });
      // F47: a draft can be edited, but not emptied.
      expect(await move(id, { ...created.json.transfer, operations_tab: [] })).toMatchObject({ status: 422, json: { code: "VALIDATION_ERROR" } });
      expect(await move(id, { status: "pending_approval" })).toMatchObject({ status: 200, json: { transfer: { status: "pending_approval", state: "qc" } } });
      expect(await move(id, { status: "posted" })).toMatchObject({ status: 200, json: { transfer: { status: "closed", state: "done" } } });
      expect(await move(id, { status: "posted" })).toMatchObject({ status: 200 });
      expect(await read(await deleteTransfer(req({}, "DELETE"), params(id)))).toMatchObject({ status: 409 });
    }, 60_000);
  });
});
