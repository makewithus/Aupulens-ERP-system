/**
 * Date filters and displays through the real query paths on a real, disposable MongoDB. Records sit either side of IST
 * midnight, so a filter using UTC day boundaries, or a display using the server's timezone, fails here. Only auth and the
 * model are mocked. Skipped unless QA_RUN_DB_TESTS=1 (see "Disposable MongoDB" in the handoff).
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import mongoose from "mongoose";

const h = vi.hoisted(() => ({ auth: vi.fn(), model: vi.fn() }));
vi.mock("@/auth", () => ({ auth: h.auth }));
vi.mock("@/lib/ai/erpAssistant", () => ({ tryErpAssistant: async () => null, safeErpError: () => ({ status: 500, body: {} }) }));
vi.mock("@/lib/ai/tenantAi", () => ({ resolveTenantAiSettings: async () => ({ tier: "x", aiSettings: {} }), callClaudeForTenant: h.model }));

import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import ActivityLog from "@/models/admin/ActivityLog";
import StockTransfer from "@/models/inventory/StockTransfer";
import { READ_TOOLS } from "@/lib/ai/brain/catalogue";
import { POST as salesQuery } from "@/app/api/sales/ai-memory-query/route";
import { POST as inventoryQuery } from "@/app/api/inventory/ai-memory-query/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const TENANT = "tenant-dates";
const scope = { tenantId: TENANT, userId: "u1", role: "admin" } as any;
const raw = (model: any, doc: object) => model.collection.insertOne(doc);
const AT = {
  "before-22": "2026-10-21T18:29:59.999Z", // 21 Oct IST
  "start-22": "2026-10-21T18:30:00.000Z",
  "dateonly-22": "2026-10-22T00:00:00.000Z",
  "end-22": "2026-10-22T18:29:59.999Z",
  "after-22": "2026-10-22T18:30:00.000Z", // 23 Oct IST
};
const ON_22 = ["PO-dateonly-22", "PO-end-22", "PO-start-22"];

const askSales = async (extracted: object) => {
  h.model.mockResolvedValue({ text: JSON.stringify(extracted) });
  return (await salesQuery({ json: async () => ({ text: "question" }) } as any)).json();
};

describe.skipIf(!run)("IST date boundaries on a real database", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Organization.create({ name: "Dates", subdomain: TENANT, ownerUserId: new mongoose.Types.ObjectId(), tier: "enterprise", subscriptionStatus: "active" });
    for (const [key, iso] of Object.entries(AT)) {
      await raw(PurchaseOrder, { tenantId: TENANT, name: `PO-${key}`, status: "approved", dateOrder: new Date(iso), totals: { amountTotal: 1 } });
      await raw(StockTransfer, { tenantId: TENANT, status: "draft", header: { name: `WH-${key}`, operationType: "incoming", scheduledDate: new Date(iso) } });
    }
    await raw(ActivityLog, { tenantId: TENANT, userName: "Asha", activity: "Login", timestamp: new Date("2026-10-22T08:35:00.000Z") });
  }, 60_000);

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(() => {
    h.model.mockReset();
    h.auth.mockResolvedValue({ user: { id: "u1", role: "admin", tenantId: TENANT } });
  });

  it("sales lookup: one day means that IST day, and shows the IST date", async () => {
    const { message } = await askSales({ entity: "purchase_order", dateFrom: "2026-10-22", dateTo: "2026-10-22" });
    expect(message).toContain("**3** purchase orders");
    for (const po of ON_22) expect(message).toContain(po);
    expect(message).not.toMatch(/PO-before-22|PO-after-22/);
    expect(message.match(/22 Oct 2026/g)!.length).toBeGreaterThanOrEqual(3);
    expect(message).not.toMatch(/21 Oct 2026 *$|23 Oct 2026/m);
  });

  it("sales lookup: the model is given India's date, not UTC's", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-10-21T19:00:00.000Z") }); // 00:30 IST on 22 Oct
    await askSales({ entity: "none" });
    vi.useRealTimers();
    expect(h.model.mock.calls[0][3]).toContain("Today's date is 2026-10-22");
  });

  it("inventory lookup: the same boundaries", async () => {
    h.model.mockResolvedValue({ text: JSON.stringify({ entity: "receipt", dateFrom: "2026-10-22", dateTo: "2026-10-22" }) });
    const { message } = await (await inventoryQuery({ json: async () => ({ text: "receipts on 22 Oct" }) } as any)).json();
    expect(message).toContain("WH-start-22");
    expect(message).toContain("WH-end-22");
    expect(message).not.toMatch(/WH-before-22|WH-after-22/);
  });

  it("Brain lookup: filter and output use the IST day", async () => {
    const result: any = await READ_TOOLS.purchase_lookup.run({ entity: "purchase_order", dateFrom: "2026-10-22", dateTo: "2026-10-22" }, scope);
    expect(result.total).toBe(3);
    expect(result.rows.map((r: any) => r.number).sort()).toEqual(ON_22);
    expect(new Set(result.rows.map((r: any) => r.date))).toEqual(new Set(["2026-10-22"]));
  });

  it("Brain lookup: an activity keeps its time of day", async () => {
    const result: any = await READ_TOOLS.admin_lookup.run({ entity: "activity" }, scope);
    expect(result.rows[0].at).toMatch(/^22 Oct 2026, 2:05 pm IST$/i);
  });

  it("stored values are untouched", async () => {
    const stored = await PurchaseOrder.collection.findOne({ tenantId: TENANT, name: "PO-start-22" });
    expect(stored!.dateOrder.toISOString()).toBe(AT["start-22"]);
  });
});
