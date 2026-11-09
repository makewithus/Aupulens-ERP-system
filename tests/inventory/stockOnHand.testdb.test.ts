/**
 * C-07/C-08/C-34 on a real, disposable MongoDB: the shared ledger rule inside actual aggregation pipelines. One product's
 * ledger mixes every writer's convention (positive "out" from transfers and manufacturing, signed "out" from stock moves,
 * a signed adjustment, a reservation). Only auth is mocked. Skipped unless QA_RUN_DB_TESTS=1 (see "Disposable MongoDB").
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";

const h = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock("@/auth", () => ({ auth: h.auth }));

import connectDB from "@/lib/db";
import Product from "@/models/inventory/Product";
import Stock from "@/models/inventory/Stock";
import { getOnHandQuantity, checkNegativeStockGuard, checkNegativeStockGuardBatch } from "@/lib/inventory/stockGuard";
import { inventoryMetrics } from "@/lib/inventory/summaryMetrics";
import { GET as stockGET } from "@/app/api/inventory/stock/route";
import { GET as levelsGET } from "@/app/api/inventory/stock/levels/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const A = "tenant-stock-a", B = "tenant-stock-b";
const widget = new mongoose.Types.ObjectId();
const foreign = new mongoose.Types.ObjectId(); // tenant B's product
const raw = (model: any, doc: object) => model.collection.insertOne(doc);
const as = (tenantId: string) => h.auth.mockResolvedValue({ user: { id: "u1", role: "inventory", tenantId } });

describe.skipIf(!run)("stock on-hand on a real database (C-07, C-08, C-34)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await raw(Product, { _id: widget, tenantId: A, header: { name: "Widget" }, tab_general_information: { standard_price: 10 } });
    await raw(Product, { _id: foreign, tenantId: B, header: { name: "Secret" }, tab_general_information: { standard_price: 99 } });
    for (const row of [
      { quantity: 10, type: "in", reference: "GRN-1" },
      { quantity: 4, type: "out", reference: "TRANSFER-OUT" }, // transfers write positive out
      { quantity: 3, type: "out", reference: "MO-ISSUE" }, // manufacturing writes positive out
      { quantity: -2, type: "out", reference: "SM-OUT" }, // stock moves write signed out
      { quantity: -1, type: "adjustment", reference: "COUNT" },
      { quantity: 5, type: "out", reference: "RESERVE", isReserved: true },
    ]) await raw(Stock, { tenantId: A, product: widget, ...row });
    await raw(Stock, { tenantId: B, product: foreign, quantity: 77, type: "in", reference: "B-GRN" });
  }, 60_000);

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  // 10 - 4 - 3 - 2 - 1 = 0 on hand; the old raw sum gave 10 + 4 + 3 - 2 - 1 + 5 = 19.
  it("getOnHandQuantity nets every convention and ignores reservations", async () => {
    expect(await getOnHandQuantity(A, String(widget))).toBe(0);
  });

  it("the negative-stock guards now block issuing stock that isn't there", async () => {
    expect((await checkNegativeStockGuard(A, String(widget), -1)).ok).toBe(false);
    expect((await checkNegativeStockGuard(A, String(widget), 2)).ok).toBe(true);
    const [batch] = await checkNegativeStockGuardBatch(A, [{ productId: String(widget), delta: -1 }]);
    expect(batch.ok).toBe(false);
  });

  it("dashboard and AI metrics use the same figure", async () => {
    const m = await inventoryMetrics(A);
    expect(m.totalValue).toBe(0);
    expect(m.lowStockCount).toBe(1);
    expect(m.lowestStock[0].quantity).toBe(0);
  });

  it("GET /api/inventory/stock returns the netted quantity", async () => {
    as(A);
    const body = await (await stockGET(new Request("http://localhost/api/inventory/stock"))).json();
    expect(body.stock[String(widget)]).toBe(0);
    expect(body.stock[String(foreign)]).toBeUndefined();
  });

  it("GET /api/inventory/stock/levels nets correctly and never reads another workspace (C-34)", async () => {
    as(A);
    const url = `http://localhost/api/inventory/stock/levels?productIds=${widget},${foreign},not-an-id`;
    const res = await levelsGET({ nextUrl: new URL(url) } as any);
    expect(res.status).toBe(200);
    const { levels } = await res.json();
    expect(levels[String(widget)]).toBe(0);
    expect(levels[String(foreign)]).toBe(0); // tenant B's 77 must not leak to tenant A
    expect(levels["not-an-id"]).toBe(0); // an invalid id no longer throws
  });
});
