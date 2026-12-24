/**
 * F60: exports, stock alerts and the AI stock checks read the kernel's stock for companies on the kernel engine, and the
 * old tables for the others. Real services and routes; only auth is mocked. QA_DISPOSABLE_MONGO_PORT=27183 QA_RUN_DB_TESTS=1.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";

const h = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock("@/auth", () => ({ auth: h.auth }));

import connectDB from "@/lib/db";
import "@/lib/dbModels";
import Organization from "@/models/admin/Organization";
import AiAnomaly from "@/models/ai/AiAnomaly";
import AiInventoryCount from "@/models/ai/AiInventoryCount";
import InventoryItem from "@/models/inventory/InventoryItem";
import Product from "@/models/inventory/Product";
import Stock from "@/models/inventory/Stock";
import { applyStartingChart, inStartingChart } from "@/lib/accounting/startingChart";
import { runProactiveDetectors } from "@/lib/agents/proactive/detectors";
import { inventory } from "@/lib/ai/brain/modules/inventory";
import { computeWeightedAverageCost, detectCountVariances, detectNegativeStock, detectSlowMoving } from "@/lib/aiRuntime/inventory/detect";
import { stockPositions } from "@/lib/export/tenantData";
import { ensureDefaultLocations } from "@/lib/inventory/locations";
import { createDocument, transition } from "@/lib/kernel";
import { GET as alertsGET } from "@/app/api/inventory/alerts/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const USER = new mongoose.Types.ObjectId().toString();
const actor = { kind: "user" as const, id: USER, role: "inventory", name: "Stores" };

async function company(tag: string, kernel: boolean) {
  const T = `t-f60-${tag}-${Date.now().toString(36)}`;
  await Organization.create({ name: T, subdomain: T, ownerUserId: USER, settings: { country: "IN", ledger: { v2: { reports: true } }, ...(kernel ? { kernel: { inventory: { enabled: true } } } : {}) } } as any);
  await applyStartingChart({ tenantId: T, createdBy: USER, rows: inStartingChart(["trading"]) });
  const product = async (code: string, over: object = {}) => {
    const p = await Product.create({ tenantId: T, header: { name: `${code} name` }, tab_general_information: { type: "consu", default_code: code, standard_price: 100 }, createdBy: USER, ...over } as any);
    // As the product form creates it: the quantity is never updated by the kernel.
    await InventoryItem.create({ tenantId: T, itemCode: code, name: `${code} name`, category: "General", unit: "Unit", quantity: 0, reorderLevel: 10, reorderQuantity: 20, unitCost: 100, totalValue: 0, warehouse: "Main Warehouse", status: "out-of-stock", createdBy: USER });
    return String(p._id);
  };
  return { T, product };
}

async function move(T: string, operation: "receipt" | "delivery", itemId: string, qty: number, day: string, unitCostMinor?: number) {
  const { warehouseId, byKind } = await ensureDefaultLocations(T, undefined, USER);
  const [from, to] = operation === "receipt" ? [byKind.supplier, byKind.internal] : [byKind.internal, byKind.customer];
  const { doc } = await createDocument({
    tenantId: T, docType: "inventory.transfer", actor,
    data: { operation, warehouseId: String(warehouseId), scheduledAt: new Date(day), lines: [{ itemId, qtyDemand: qty, qtyDone: qty, unitCostMinor, fromLocationId: String(from._id), toLocationId: String(to._id) }] },
  });
  await transition({ tenantId: T, docType: "inventory.transfer", docId: String(doc._id), action: "validate", actor, idempotencyKey: `v-${doc._id}`, payload: { doneAt: day } });
}

async function alerts(T: string, query = "") {
  h.auth.mockResolvedValue({ user: { id: USER, role: "inventory", tenantId: T } });
  return (await alertsGET(new Request(`http://localhost/api/inventory/alerts?${query}`) as any)).json();
}
const lookup = (T: string, args: object) => inventory.read!.inventory_lookup.run({ entity: "item", ...args }, { tenantId: T, userId: USER, role: "inventory" } as any) as Promise<any>;
const det08 = async (T: string) => {
  await runProactiveDetectors(T, { only: ["DET-08"] });
  return AiAnomaly.find({ tenantId: T, detectorId: "DET-08" }).lean<any[]>();
};

describe.skipIf(!run)("F60 stock readers", () => {
  beforeAll(async () => { await connectDB(); }, 60_000);
  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }, 60_000);

  it("a kernel company: 30 of 50 left at 110, one product at 4, one oversold", async () => {
    const { T, product } = await company("new", true);
    const [rod, bolt, nut] = [await product("ROD"), await product("BOLT"), await product("NUT", { allowNegativeStock: true })];
    await move(T, "receipt", rod, 50, "2026-01-05T06:00:00Z", 110_00);
    await move(T, "delivery", rod, 20, "2026-01-06T06:00:00Z");
    await move(T, "receipt", bolt, 4, "2026-12-20T06:00:00Z", 50_00);
    await move(T, "receipt", nut, 1, "2026-12-20T06:00:00Z", 10_00);
    await move(T, "delivery", nut, 3, "2026-12-21T06:00:00Z");
    // Rows left from before the move to the kernel must not be counted again.
    await Stock.collection.insertOne({ tenantId: T, product: new mongoose.Types.ObjectId(rod), quantity: 999, type: "in", reference: "OLD" } as any);

    const positions = Object.fromEntries((await stockPositions(T)).map((p) => [p.item, [p.qty, p.valueMinor]]));
    expect(positions).toMatchObject({ ROD: [30, 330_000], BOLT: [4, 20_000] });
    expect(positions.NUT[0]).toBe(-2);

    const all = await alerts(T);
    expect(all.alerts.map((a: any) => [a.itemCode, a.quantity])).toEqual([["NUT", -2], ["BOLT", 4]]);
    expect(all.kpis).toMatchObject({ total: 2, outOfStock: 1, critical: 1, totalValuation: 4000 });
    expect((await alerts(T, "status=critical&page=1")).alerts.map((a: any) => a.itemCode)).toEqual(["BOLT"]);
    expect((await alerts(T, "search=nut")).total).toBe(1);
    expect(await alerts(T, "page=2&limit=1")).toMatchObject({ total: 2, page: 2, totalPages: 2, alerts: [{ itemCode: "BOLT" }] });

    expect((await lookup(T, { status: "reorder", operation: "count" })).total).toBe(2);
    expect((await lookup(T, { status: "in-stock" })).rows).toMatchObject([{ code: "ROD", quantity: 30, status: "in-stock" }]);

    const negative = await detectNegativeStock(T);
    expect(negative).toMatchObject([{ productId: nut, productName: "NUT name", qty: -2 }]);
    expect(negative[0].causingSequence.map((s) => s.runningBalance)).toEqual([1, -2]);
    expect(negative[0].causingSequence.every((s) => s.reference)).toBe(true);
    expect(await computeWeightedAverageCost(T, rod)).toMatchObject({ weightedAverageCost: 110, onHandQty: 30 });
    await AiInventoryCount.collection.insertOne({ tenantId: T, productId: new mongoose.Types.ObjectId(rod), countedQty: 28, countedAt: new Date() } as any);
    expect(await detectCountVariances(T)).toMatchObject([{ systemQty: 30, variance: -2, valuedAt: -220 }]);
    expect((await detectSlowMoving(T)).map((f) => f.productId)).toEqual([rod]);

    // Stock is valued at 110, not the standard price of 100: only the oversold product is an alert, not the ledger tie.
    expect((await det08(T)).map((f) => f.suppressionKey)).toEqual([`det08:neg:${nut}`]);
  }, 120_000);

  it("a company on the old engine still reads the old tables", async () => {
    const { T, product } = await company("old", false);
    const rod = await product("ROD");
    await Stock.collection.insertOne({ tenantId: T, product: new mongoose.Types.ObjectId(rod), quantity: 7, type: "in", reference: "GRN", warehouse: "Main", createdAt: new Date() } as any);
    expect(await stockPositions(T)).toMatchObject([{ item: "ROD", qty: 7, valueMinor: 0 }]);
    expect((await alerts(T)).alerts).toMatchObject([{ itemCode: "ROD", quantity: 0 }]);
    expect((await lookup(T, { status: "out-of-stock" })).rows).toMatchObject([{ code: "ROD", quantity: 0 }]);
    expect(await detectNegativeStock(T)).toEqual([]);
  }, 60_000);
});
