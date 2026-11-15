/**
 * DEF-INV-ZERO-QTY: no customer-invoice API persists a line with a zero or negative quantity.
 * Sales invoices (SalesInvoice) and finance/legacy customer invoices (Invoice, out_invoice drafts).
 * Disposable local MongoDB only; skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Customer from "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Invoice from "@/models/finance/Invoice";
import { ensureChartOfAccounts } from "@/lib/accounting/coa-seeder";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-zero-qty";
const USER = new mongoose.Types.ObjectId().toString();
const DUE = new Date(Date.now() + 30 * 86_400_000).toISOString();
let customerId: string;

const call = async (path: string, method: string, body: object, handler: (req: any, ctx?: any) => Promise<Response>, ctx?: object) => {
  const res = await handler(makeRequest(`http://localhost${path}`, { method, body: JSON.stringify(body) }), ctx);
  return { status: res.status, json: await res.json() };
};
const salesBody = (qty: number) => ({
  customerId, invoiceDate: new Date().toISOString(), dueDate: DUE, status: "saved",
  lineItems: [{ name: "Service", qty, unitPrice: 1000, discount: 0, discountMode: "percent", taxRate: 0 }],
});

describe.skipIf(!run)("zero-quantity customer invoice lines are refused (DEF-INV-ZERO-QTY)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all([Customer.init(), (SalesInvoice as any).init(), Invoice.init()]);
    await ensureChartOfAccounts(T, USER);
    customerId = String((await Customer.create({ tenantId: T, header: { name: "Qty Co", displayName: "Qty Co", is_company: true }, createdBy: new mongoose.Types.ObjectId() }))._id);
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "admin" } } as any);
  }, 60_000);

  afterEach(async () => {
    await Promise.all([(SalesInvoice as any).deleteMany({ tenantId: T }), Invoice.deleteMany({ tenantId: T })]);
  });

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
  });

  it.each([0, -2])("sales invoice POST with qty %s is refused and nothing is saved", async (qty) => {
    const { POST } = await import("@/app/api/sales/invoices/route");
    const res = await call("/api/sales/invoices", "POST", salesBody(qty), POST);
    expect(res.status).toBe(400);
    expect(await (SalesInvoice as any).countDocuments({ tenantId: T })).toBe(0);
  });

  it("sales invoice PATCH to qty 0 is refused and the stored line is unchanged", async () => {
    const { POST } = await import("@/app/api/sales/invoices/route");
    const { PATCH } = await import("@/app/api/sales/invoices/[id]/route");
    const created = await call("/api/sales/invoices", "POST", salesBody(2), POST);
    expect(created.status).toBe(201);
    const id = created.json.data._id;
    const res = await call(`/api/sales/invoices/${id}`, "PATCH", { lineItems: salesBody(0).lineItems }, PATCH, { params: Promise.resolve({ id }) });
    expect(res.status).toBe(400);
    expect(((await (SalesInvoice as any).findById(id).lean()) as any).lineItems[0].qty).toBe(2);
  });

  it.each([0, -1])("finance invoice POST (invoiceLines) with quantity %s is refused and nothing is saved", async (quantity) => {
    const { POST } = await import("@/app/api/finance/invoices/route");
    const res = await call("/api/finance/invoices", "POST", { partnerId: customerId, dueDate: DUE, invoiceLines: [{ name: "Line", quantity, priceUnit: 100, priceSubtotal: 0 }] }, POST);
    expect(res.status).toBe(400);
    expect(await Invoice.countDocuments({ tenantId: T })).toBe(0);
  });

  it("finance invoice POST (items) with quantity 0 is refused instead of silently saved as 1", async () => {
    const { POST } = await import("@/app/api/finance/invoices/route");
    const res = await call("/api/finance/invoices", "POST", { partnerId: customerId, dueDate: DUE, items: [{ description: "Line", quantity: 0, rate: 100, amount: 0 }] }, POST);
    expect(res.status).toBe(400);
    expect(await Invoice.countDocuments({ tenantId: T })).toBe(0);
  });

  it("legacy accounting invoice POST with quantity 0 is refused and nothing is saved", async () => {
    const { POST } = await import("@/app/api/accounting/invoices/route");
    const res = await call("/api/accounting/invoices", "POST", { partnerId: customerId, invoiceLines: [{ name: "Line", quantity: 0, priceUnit: 100 }] }, POST);
    expect(res.status).toBe(400);
    expect(await Invoice.countDocuments({ tenantId: T })).toBe(0);
  });

  it("valid quantities, and lines that omit quantity (schema default 1), still save on every route", async () => {
    const sales = await import("@/app/api/sales/invoices/route");
    const finance = await import("@/app/api/finance/invoices/route");
    const legacy = await import("@/app/api/accounting/invoices/route");
    expect((await call("/api/sales/invoices", "POST", salesBody(3), sales.POST)).status).toBe(201);
    expect((await call("/api/finance/invoices", "POST", { partnerId: customerId, dueDate: DUE, invoiceLines: [{ name: "A", quantity: 2, priceUnit: 50 }, { name: "B", priceUnit: 10 }] }, finance.POST)).status).toBe(201);
    expect((await call("/api/finance/invoices", "POST", { partnerId: customerId, dueDate: DUE, items: [{ description: "C", quantity: 0.5, rate: 100, amount: 50 }] }, finance.POST)).status).toBe(201);
    expect((await call("/api/accounting/invoices", "POST", { partnerId: customerId, invoiceLines: [{ name: "D", quantity: 1, priceUnit: 100 }] }, legacy.POST)).status).toBe(201);
    const quantities = ((await Invoice.find({ tenantId: T }).lean()) as any[]).flatMap((i) => i.invoiceLines.map((l: any) => l.quantity)).sort();
    expect(quantities).toEqual([0.5, 1, 1, 2]);
  });
});
