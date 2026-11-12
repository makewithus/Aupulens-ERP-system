/**
 * MA-5: the legacy PATCH /api/sales/sale-orders/[id] (no UI caller; screens use /api/sales/sales-orders/[id]) checks
 * `status` with the shared isValidTransition after mapping the legacy names (sale, sent, cancel, done), treats a resent
 * status as no change, checks it before any Q2C transition runs, and ignores the server-owned invoice links, conversion
 * lock and revenue recognition. Real disposable MongoDB (standalone is enough); only auth and the AI-runtime event
 * emitter are mocked. Skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Customer from "@/models/sales/Customer";
import SaleOrder from "@/models/sales/SaleOrder";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-ma5-sale-orders";
const USER = new mongoose.Types.ObjectId().toString();

let partnerId: mongoose.Types.ObjectId;
const order = (extra: object = {}) =>
  SaleOrder.create({
    tenantId: T, status: "draft", header: { name: `SO-${new mongoose.Types.ObjectId()}`, partnerId },
    orderLines: [{ name: "Service", productQty: 1, priceUnit: 100, priceSubtotal: 100 }],
    totals: { amountUntaxed: 100, amountTax: 0, amountTotal: 100 }, createdBy: USER, ...extra,
  });
const patch = async (id: unknown, body: object) => {
  const { PATCH } = await import("@/app/api/sales/sale-orders/[id]/route");
  return PATCH(makeRequest(`http://localhost/api/sales/sale-orders/${id}`, { method: "PATCH", body: JSON.stringify(body) }), { params: Promise.resolve({ id: String(id) }) });
};
const load = async (id: unknown) => (await SaleOrder.findById(id).lean()) as any;

describe.skipIf(!run)("legacy sale-order PATCH integrity (MA-5)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(mongoose.connection.host).toMatch(/^(127\.0\.0\.1|localhost)$/);
    partnerId = (await Customer.create({ tenantId: T, header: { name: "SO Co", displayName: "SO Co", is_company: true }, createdBy: new mongoose.Types.ObjectId() }))._id as any;
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "sales" } } as any);
  }, 60_000);

  afterEach(async () => {
    await SaleOrder.deleteMany({ tenantId: T });
  });

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("follows the document workflow: draft → sent → sale → cancel", async () => {
    const so = await order();
    expect((await patch(so._id, { status: "sent" })).status).toBe(200);
    expect((await load(so._id)).status).toBe("pending_approval");
    expect((await patch(so._id, { status: "sale" })).status).toBe(200);
    expect((await load(so._id)).status).toBe("approved");
    expect((await patch(so._id, { status: "cancel" })).status).toBe(200);
    expect((await load(so._id)).status).toBe("cancelled");
  });

  it("refuses jumps the workflow doesn't allow, including the legacy draft → sale and sale → done (owner Q1)", async () => {
    const draft = await order();
    for (const status of ["sale", "done", "posted"]) {
      expect((await patch(draft._id, { status })).status).toBe(400);
    }
    expect((await load(draft._id)).status).toBe("draft");

    const confirmed = await order({ status: "approved" });
    expect((await patch(confirmed._id, { status: "done" })).status).toBe(400);
    const cancelled = await order({ status: "cancelled" });
    expect((await patch(cancelled._id, { status: "sale" })).status).toBe(400);
    expect((await load(confirmed._id)).status).toBe("approved");
    expect((await load(cancelled._id)).status).toBe("cancelled");
  });

  it("treats a resent status as no change and still saves the other fields", async () => {
    const so = await order({ status: "approved" });
    const res = await patch(so._id, { status: "sale", "header.validityDate": "2030-01-01T00:00:00.000Z" });
    expect(res.status).toBe(200);
    const saved = await load(so._id);
    expect(saved.status).toBe("approved");
    expect(new Date(saved.header.validityDate).toISOString()).toBe("2030-01-01T00:00:00.000Z");
  });

  it("checks the status before the Q2C transition, so a refused request moves nothing", async () => {
    const so = await order();
    const before = (await load(so._id)).q2cStatus;
    expect((await patch(so._id, { status: "done", q2cStatus: "fulfillment" })).status).toBe(400);
    expect(await load(so._id)).toMatchObject({ status: "draft", q2cStatus: before });
  });

  it("ignores the invoice links, conversion lock and revenue recognition, including dotted paths", async () => {
    const so = await order();
    const foreignId = new mongoose.Types.ObjectId().toString();
    const res = await patch(so._id, {
      invoiceIds: [foreignId], "invoiceIds.0": foreignId, salesInvoiceIds: [foreignId],
      invoiceConversionStartedAt: new Date().toISOString(), revenueRecognition: { amount: 999, recognizedAt: new Date().toISOString() },
      "revenueRecognition.amount": 999, "header.validityDate": "2031-01-01T00:00:00.000Z",
    });
    expect(res.status).toBe(200);
    const saved = await load(so._id);
    expect(saved.invoiceIds ?? []).toHaveLength(0);
    expect(saved.salesInvoiceIds ?? []).toHaveLength(0);
    expect(saved.invoiceConversionStartedAt ?? null).toBeNull();
    expect(saved.revenueRecognition?.amount ?? null).toBeNull();
    expect(new Date(saved.header.validityDate).toISOString()).toBe("2031-01-01T00:00:00.000Z");
  });
});
