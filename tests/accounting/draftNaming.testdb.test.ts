/**
 * C-25: Invoice has a unique {tenantId, name} index, and both invoice POST routes used to name every unnamed draft
 * "Draft", so the second one failed. Each draft is now named `DRAFT-<its own _id>`, and a client `name` or
 * `invoiceNumber` is ignored. Real disposable MongoDB (standalone is enough); only auth and the AI-runtime event
 * emitter are mocked. Skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Customer from "@/models/sales/Customer";
import Invoice from "@/models/finance/Invoice";
import { makeRequest } from "./_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-c25-draft-naming";
const USER = new mongoose.Types.ObjectId().toString();

let partnerId: string;
const body = () => ({
  partnerId, dueDate: new Date(Date.now() + 86_400_000).toISOString(), state: "draft",
  invoiceLines: [{ name: "Service", quantity: 1, priceUnit: 100, priceSubtotal: 100 }], amountUntaxed: 100, amountTax: 0, amountTotal: 100,
});
const routes = {
  legacy: async (payload: object) => {
    const { POST } = await import("@/app/api/accounting/invoices/route");
    const res = await POST(makeRequest("http://localhost/api/accounting/invoices", { method: "POST", body: JSON.stringify(payload) }));
    return { status: res.status, id: res.status === 201 ? (await res.json())._id : null };
  },
  finance: async (payload: object) => {
    const { POST } = await import("@/app/api/finance/invoices/route");
    const res = await POST(makeRequest("http://localhost/api/finance/invoices", { method: "POST", body: JSON.stringify(payload) }));
    return { status: res.status, id: res.status === 201 ? (await res.json()).invoice._id : null };
  },
};

describe.skipIf(!run)("C-25 draft invoice naming", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(mongoose.connection.host).toMatch(/^(127\.0\.0\.1|localhost)$/);
    await Invoice.init(); // the unique {tenantId, name} index must exist for the collision to be real
    partnerId = String((await Customer.create({ tenantId: T, header: { name: "Party", displayName: "Party", is_company: true }, createdBy: new mongoose.Types.ObjectId() }))._id);
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "finance" } } as any);
  }, 60_000);

  afterEach(async () => {
    await Invoice.deleteMany({ tenantId: T });
  });

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  for (const [route, post] of Object.entries(routes)) {
    describe(`${route} invoice POST`, () => {
      it("names every unnamed draft after its own id, so several can coexist", async () => {
        const created = [await post(body()), await post(body()), await post(body())];
        expect(created.map((c) => c.status)).toEqual([201, 201, 201]);
        for (const { id } of created) {
          expect(((await Invoice.findById(id).lean()) as any).name).toBe(`DRAFT-${id}`);
        }
        expect(new Set(created.map((c) => c.id)).size).toBe(3);
      });

      it("ignores a client name and invoice number, even when two requests send the same ones", async () => {
        const forged = { ...body(), name: "INV/2026/001", invoiceNumber: "INV/2026/001" };
        const created = [await post(forged), await post(forged)];
        expect(created.map((c) => c.status)).toEqual([201, 201]);
        for (const { id } of created) {
          expect(((await Invoice.findById(id).lean()) as any).name).toBe(`DRAFT-${id}`);
        }
        expect(await Invoice.countDocuments({ tenantId: T, name: "INV/2026/001" })).toBe(0);
      });
    });
  }
});
