/**
 * B18 through the real legacy route on a real, disposable MongoDB. No reorder alerts is not the same as healthy stock:
 * alerts are read from InventoryItem, and products from Product. Only auth and the model are mocked.
 * Skipped unless QA_RUN_DB_TESTS=1 (see "Disposable MongoDB" in the handoff).
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";

const h = vi.hoisted(() => ({ auth: vi.fn(), model: vi.fn() }));
vi.mock("@/auth", () => ({ auth: h.auth }));
vi.mock("@/lib/ai/erpAssistant", () => ({ tryErpAssistant: async () => null, safeErpError: () => ({ status: 500, body: {} }) }));
vi.mock("@/lib/ai/tenantAi", () => ({ resolveTenantAiSettings: async () => ({ tier: "x", aiSettings: {} }), callClaudeForTenant: h.model }));

import connectDB from "@/lib/db";
import Product from "@/models/inventory/Product";
import Stock from "@/models/inventory/Stock";
import InventoryItem from "@/models/inventory/InventoryItem";
import { POST } from "@/app/api/inventory/ai-memory-query/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const raw = (model: any, doc: object) => model.collection.insertOne(doc);
const EMPTY = "tenant-empty", STOCKED = "tenant-stocked", ALERTED = "tenant-alerted";
const ask = async (tenantId: string, extracted: object) => {
  h.auth.mockResolvedValue({ user: { id: "u1", role: "admin", tenantId } });
  h.model.mockResolvedValue({ text: JSON.stringify(extracted) });
  return (await (await POST({ json: async () => ({ text: "Which items are low on stock?" }) } as any)).json()).message as string;
};
const LOW = { entity: "alert", status: "low_stock" };

describe.skipIf(!run)("B18 low stock answers on a real database", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    const low = new mongoose.Types.ObjectId(), plenty = new mongoose.Types.ObjectId();
    await raw(Product, { _id: low, tenantId: STOCKED, header: { name: "Widget" }, tab_general_information: { standard_price: 10 } });
    await raw(Product, { _id: plenty, tenantId: STOCKED, header: { name: "Gadget" }, tab_general_information: { standard_price: 2 } });
    await raw(Stock, { tenantId: STOCKED, product: low, quantity: 3 });
    await raw(Stock, { tenantId: STOCKED, product: plenty, quantity: 50 });
    await raw(InventoryItem, { tenantId: ALERTED, name: "Bolt", itemCode: "B1", quantity: 8, reorderLevel: 10, unit: "pcs", warehouse: "Main" });
  }, 60_000);

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it.each([["the low-stock question", LOW], ["a plain alerts question", { entity: "alert" }]])("zero products: %s gives the figures and can't assess health", async (_name, extracted) => {
    const message = await ask(EMPTY, extracted);
    expect(message).toBe("Products: 0\nStock value: ₹0\nLow-stock products: 0\nStock health: can't be assessed, because no inventory products are recorded.");
  });

  it("products but no alerts: reports the dashboard's real low-stock count, not healthy", async () => {
    const message = await ask(STOCKED, LOW);
    expect(message).toContain("No active reorder alerts right now.");
    expect(message).toContain("2 products, total stock value ₹130, 1 low on stock");
    expect(message).not.toMatch(/healthy/i);
  });

  it("real alerts still list exactly as before", async () => {
    const message = await ask(ALERTED, LOW);
    expect(message).toContain("Found **1** active alert");
    expect(message).toContain("Bolt (B1)");
  });

  it("a filtered search with no match says only that", async () => {
    expect(await ask(STOCKED, { entity: "alert", nameQuery: "Nothing" })).toBe('No active reorder alerts matching "Nothing" right now.');
    expect(await ask(STOCKED, { entity: "alert", status: "out_of_stock" })).toBe("No active reorder alerts for out of stock right now.");
  });

  it("if the figures can't be read, it says only what it knows and never claims health", async () => {
    vi.spyOn(Stock, "aggregate").mockImplementationOnce(() => { throw new Error("down"); });
    expect(await ask(STOCKED, LOW)).toBe("No active reorder alerts right now.");
    vi.restoreAllMocks();
  });

  it("a role refused alerts is still refused before any figures", async () => {
    h.auth.mockResolvedValue({ user: { id: "u1", role: "finance", tenantId: STOCKED } });
    h.model.mockResolvedValue({ text: JSON.stringify(LOW) });
    const body = await (await POST({ json: async () => ({ text: "low stock" }) } as any)).json();
    expect(body.message).toMatch(/doesn't have access/);
  });
});
