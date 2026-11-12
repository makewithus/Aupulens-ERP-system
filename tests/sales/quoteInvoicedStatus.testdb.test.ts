/**
 * MA-6: only invoicing (lib/sales/quoteInvoice.ts, C-40) marks a quotation invoiced. The quote PATCH and
 * createSalesQuote (quote POST and the AI quote paths) refuse a client `invoiced` with 400 instead of locking a quote
 * that has no invoice; ordinary saves and the invoiced-quote lock are unchanged. Real disposable MongoDB (standalone is
 * enough); only auth is mocked. Skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Customer from "@/models/sales/Customer";
import SalesQuotation from "@/models/sales/SalesQuotation";
import Counter from "@/models/shared/Counter";
import { createSalesQuote } from "@/lib/sales/createQuote";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-ma6-quotes";
const USER = new mongoose.Types.ObjectId().toString();

let customerId: string;
const quoteBody = (extra: object = {}) => ({
  customerId, lineItems: [{ name: "Service", qty: 2, unitPrice: 500, discount: 0, discountMode: "percent", taxRate: 0 }], ...extra,
});
const post = async (body: object) => {
  const { POST } = await import("@/app/api/sales/quotes/route");
  return POST(makeRequest("http://localhost/api/sales/quotes", { method: "POST", body: JSON.stringify(body) }));
};
const patch = async (id: unknown, body: object) => {
  const { PATCH } = await import("@/app/api/sales/quotes/[id]/route");
  return PATCH(makeRequest(`http://localhost/api/sales/quotes/${id}`, { method: "PATCH", body: JSON.stringify(body) }) as any, { params: Promise.resolve({ id: String(id) }) });
};
const load = async (id: unknown) => (await SalesQuotation.findById(id).lean()) as any;

describe.skipIf(!run)("quotes can't be marked invoiced by the client (MA-6)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(mongoose.connection.host).toMatch(/^(127\.0\.0\.1|localhost)$/);
    await SalesQuotation.init();
    customerId = String((await Customer.create({ tenantId: T, header: { name: "Quote Co", displayName: "Quote Co", is_company: true }, createdBy: new mongoose.Types.ObjectId() }))._id);
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "sales" } } as any);
  }, 60_000);

  afterEach(async () => {
    await Promise.all([SalesQuotation.deleteMany({ tenantId: T }), Counter.deleteMany({})]);
  });

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("POST and createSalesQuote refuse invoiced with 400 and create nothing", async () => {
    expect((await post(quoteBody({ status: "invoiced" }))).status).toBe(400);
    await expect(createSalesQuote(T, USER, quoteBody({ status: "invoiced" }))).rejects.toMatchObject({ status: 400, code: "INVALID_INPUT" });
    expect(await SalesQuotation.countDocuments({ tenantId: T })).toBe(0);
  });

  it("POST still creates draft and sent quotes", async () => {
    for (const status of ["draft", "sent"]) {
      const res = await post(quoteBody({ status }));
      expect(res.status).toBe(201);
      expect((await res.json()).data.status).toBe(status);
    }
  });

  it("PATCH refuses draft or sent → invoiced and leaves the quote editable", async () => {
    const id = (await (await post(quoteBody())).json()).data._id;
    expect((await patch(id, { status: "invoiced" })).status).toBe(400);
    expect((await load(id)).status).toBe("draft");
    expect((await patch(id, { status: "sent" })).status).toBe(200);
    expect((await patch(id, { status: "invoiced" })).status).toBe(400);
    expect((await patch(id, { subject: "Revised" })).status).toBe(200);
    expect(await load(id)).toMatchObject({ status: "sent", subject: "Revised" });
  });

  it("an invoiced quote may resend its own status, and stays locked against reverting", async () => {
    const id = (await (await post(quoteBody())).json()).data._id;
    await SalesQuotation.updateOne({ _id: id, tenantId: T }, { $set: { status: "invoiced" } }); // as quoteInvoice.ts does
    expect((await patch(id, { status: "invoiced", subject: "Note" })).status).toBe(200);
    expect((await patch(id, { status: "draft" })).status).toBe(409);
    expect((await load(id)).status).toBe("invoiced");
  });
});
