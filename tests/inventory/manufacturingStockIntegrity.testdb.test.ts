/**
 * C-10, quantity part (Phase 2, 2026-11-15): manufacturing material issue and finish, real route, disposable replica
 * set. Skipped unless QA_RUN_DB_TESTS=1. No accounting is posted here (WIP/costing await D-04c/D-04d).
 *   - issue refuses insufficient component stock (summed per product) and writes nothing;
 *   - stage change and stock rows commit together, once: concurrent issue/finish write the rows a single time;
 *   - the legacy close doesn't consume components already issued.
 */
import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Stock from "@/models/inventory/Stock";
import Product from "@/models/inventory/Product";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import { supportsTransactions } from "@/lib/accounting/financialTransaction";
import { getOnHandQuantity } from "@/lib/inventory/stockGuard";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-c10-manufacturing";
const USER = new mongoose.Types.ObjectId();
let p1: string, p2: string, fg: string;

const product = async (name: string) =>
  String((await Product.create({ tenantId: T, header: { name }, tab_general_information: { type: "consu" }, createdBy: USER } as any))._id);
const receive = (productId: string, quantity: number) =>
  Stock.create({ tenantId: T, product: productId, quantity, type: "in", reference: "OPENING" } as any);
const order = (productionStatus: string, components: { productId: string; toConsume: number }[], extra: object = {}) =>
  ManufacturingOrder.create({
    tenantId: T, header: { name: `WH/MO/${new mongoose.Types.ObjectId()}`, productId: fg, quantity: 2 },
    components_tab: components, productionStatus, ...extra,
  } as any);
const patch = async (id: unknown, body: object) => {
  const { PATCH } = await import("@/app/api/inventory/operations/manufacturing/[id]/route");
  const res = await PATCH(makeRequest(`http://localhost/api/inventory/operations/manufacturing/${id}`, { method: "PATCH", body: JSON.stringify(body) }) as any, { params: Promise.resolve({ id: String(id) }) });
  return { status: res.status, body: await res.json() };
};
const rowsFor = async (mo: any) => (await Stock.find({ tenantId: T, reference: mo.header.name }).lean()) as any[];

describe.skipIf(!run)("C-10 manufacturing stock integrity (quantities only)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(mongoose.connection.host).toMatch(/^(127\.0\.0\.1|localhost)$/);
    expect(supportsTransactions()).toBe(true);
    await Promise.all([Stock.init(), Product.init(), ManufacturingOrder.init()]);
    [p1, p2, fg] = [await product("Component 1"), await product("Component 2"), await product("Finished")];
    vi.mocked(auth).mockResolvedValue({ user: { id: String(USER), tenantId: T, role: "inventory" } } as any);
  }, 60_000);

  afterEach(async () => {
    await Promise.all([Stock.deleteMany({ tenantId: T }), ManufacturingOrder.deleteMany({ tenantId: T })]);
  });

  it("material issue consumes the components once and lowers on-hand", async () => {
    await receive(p1, 10);
    await receive(p2, 5);
    const mo = await order("material_reserved", [{ productId: p1, toConsume: 4 }, { productId: p2, toConsume: 3 }]);
    const r = await patch(mo._id, { productionStatus: "material_issued" });
    expect(r.status).toBe(200);
    expect(r.body.order.productionStatus).toBe("material_issued");
    expect(await getOnHandQuantity(T, p1)).toBe(6);
    expect(await getOnHandQuantity(T, p2)).toBe(2);
  });

  it("insufficient component stock refuses the issue and writes nothing (lines summed per product)", async () => {
    await receive(p1, 5);
    const mo = await order("material_reserved", [{ productId: p1, toConsume: 3 }, { productId: p1, toConsume: 3 }]);
    const r = await patch(mo._id, { productionStatus: "material_issued" });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/Insufficient stock/);
    expect(await rowsFor(mo)).toHaveLength(0);
    expect(((await ManufacturingOrder.findById(mo._id).lean()) as any).productionStatus).toBe("material_reserved");
    expect(await getOnHandQuantity(T, p1)).toBe(5);
  });

  it("two concurrent 'Issue material' requests: one succeeds, one 409, components consumed once", async () => {
    await receive(p1, 10);
    const mo = await order("material_reserved", [{ productId: p1, toConsume: 4 }]);
    const results = await Promise.all([patch(mo._id, { productionStatus: "material_issued" }), patch(mo._id, { productionStatus: "material_issued" })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await rowsFor(mo)).filter((r) => r.type === "out")).toHaveLength(1);
    expect(await getOnHandQuantity(T, p1)).toBe(6);
  });

  it("two concurrent 'Finish' requests: finished goods received once", async () => {
    const mo = await order("qc_passed", []);
    const results = await Promise.all([patch(mo._id, { productionStatus: "finished" }), patch(mo._id, { productionStatus: "finished" })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await rowsFor(mo)).filter((r) => r.type === "in")).toHaveLength(1);
    expect(await getOnHandQuantity(T, fg)).toBe(2);
  });

  it("legacy close after material was issued receives the finished goods without consuming components again", async () => {
    await receive(p1, 10);
    const mo = await order("in_production", [{ productId: p1, toConsume: 4 }], { materialIssue: { issuedAt: new Date() } });
    const r = await patch(mo._id, { status: "closed" });
    expect(r.status).toBe(200);
    const rows = await rowsFor(mo);
    expect(rows.filter((x) => x.type === "out")).toHaveLength(0);
    expect(rows.filter((x) => x.type === "in")).toHaveLength(1);
    expect(await getOnHandQuantity(T, p1)).toBe(10);
  });
});
