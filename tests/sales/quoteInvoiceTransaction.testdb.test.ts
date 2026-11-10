/**
 * C-40: quote-to-invoice conversion on a replica set (transactions active). Before the fix, parallel queries on the
 * transaction session failed with "transaction number ... does not match", and the sales journal was written outside
 * the transaction (left behind on rollback). Real disposable MongoDB that must be a replica set; only auth and the
 * AI-runtime event emitter are mocked. Skipped unless QA_RUN_DB_TESTS=1.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import mongoose from "mongoose";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({ safeEmitEvent: vi.fn() }));

import { auth } from "@/auth";
import { safeEmitEvent } from "@/lib/aiRuntime/runtime/safeEmit";
import connectDB from "@/lib/db";
import Customer from "@/models/sales/Customer";
import Organization from "@/models/admin/Organization";
import SaleOrder from "@/models/sales/SaleOrder";
import SalesQuotation from "@/models/sales/SalesQuotation";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import JournalEntry from "@/models/finance/JournalEntry";
import { ensureChartOfAccounts } from "@/lib/accounting/coa-seeder";
import { supportsTransactions } from "@/lib/accounting/financialTransaction";
import { convertQuoteToInvoice } from "@/lib/sales/quoteInvoice";
import { createInvoiceForOrder } from "@/lib/sales/pipelineDeals";
import { makeRequest } from "../accounting/_helpers/routeTestUtils";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "tenant-c40-q2c";
const USER = new mongoose.Types.ObjectId().toString();
let customer: any;
/** For every journal.posted event: was the journal already committed (visible outside any session)? */
let eventsSawCommitted: boolean[] = [];

const quote = () =>
  SalesQuotation.create({
    tenantId: T, quoteNumber: `Q-${new mongoose.Types.ObjectId()}`, customerId: customer._id, createdBy: USER, status: "accepted",
    lineItems: [{ name: "Watch", qty: 1, unitPrice: 1000, discount: 10, discountMode: "percent", taxRate: 18 }],
    taxableAmount: 900, totalDiscount: 100, totalAmount: 1062,
  });
const counts = async () => ({
  invoices: await SalesInvoice.countDocuments({ tenantId: T }),
  journals: await JournalEntry.countDocuments({ tenantId: T }),
});

describe.skipIf(!run)("quote-to-invoice conversion inside a transaction (C-40)", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    expect(supportsTransactions()).toBe(true); // the bug only exists on a replica set
    await Promise.all([Customer, Organization, SaleOrder, SalesQuotation, SalesInvoice, JournalEntry].map((m: any) => m.init()));
    await ensureChartOfAccounts(T, USER);
    await Organization.create({ name: "C40", subdomain: T, ownerUserId: USER, settings: { state: "Maharashtra" } });
    customer = await Customer.create({ tenantId: T, header: { name: "C40 customer" }, address_tab: { state_name: "Karnataka" }, createdBy: USER });
    vi.mocked(auth).mockResolvedValue({ user: { id: USER, tenantId: T, role: "admin" } } as any);
  }, 60_000);

  beforeEach(() => {
    eventsSawCommitted = [];
    vi.mocked(safeEmitEvent).mockImplementation(async (_t, _k, payload: any) => {
      eventsSawCommitted.push(Boolean(await JournalEntry.exists({ _id: payload.journalEntryId, tenantId: T })));
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all([SaleOrder, SalesQuotation, SalesInvoice, JournalEntry].map((m: any) => m.deleteMany({ tenantId: T })));
  });

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("converts inside a transaction: one invoice, one journal, event after commit, documents usable afterwards", async () => {
    const q = await quote();
    const inv = await convertQuoteToInvoice({ tenantId: T, userId: USER, quote: q });
    expect(inv.status).toBe("saved");
    expect(inv.placeOfSupply).toBe("Karnataka"); // calculation unchanged: interstate → IGST
    expect(inv.taxes.gstBreakup[0].label).toBe("IGST");
    expect(await counts()).toEqual({ invoices: 1, journals: 1 });
    expect(((await SalesQuotation.findById(q._id).lean()) as any).status).toBe("invoiced");
    expect(eventsSawCommitted).toEqual([true]);
    // The ended session is detached, so callers (pipeline sync) can save these documents again.
    expect(inv.$session()).toBeNull();
    expect(q.$session()).toBeNull();
    q.customerNotes = "after conversion";
    await expect(q.save()).resolves.toBeTruthy();
  });

  it("rolls back on failure: no invoice and no journal left behind, quote released, no event", async () => {
    const q = await quote();
    vi.spyOn(q, "save").mockRejectedValueOnce(new Error("injected link failure"));
    await expect(convertQuoteToInvoice({ tenantId: T, userId: USER, quote: q })).rejects.toThrow("injected");
    expect(await counts()).toEqual({ invoices: 0, journals: 0 });
    const after = (await SalesQuotation.findById(q._id).lean()) as any;
    expect(after.isConverting).toBe(false);
    expect(after.convertedInvoiceId ?? null).toBeNull();
    expect(eventsSawCommitted).toEqual([]);
  });

  it("a retry after a failed conversion creates exactly one invoice and one journal", async () => {
    const q = await quote();
    vi.spyOn(q, "save").mockRejectedValueOnce(new Error("injected link failure"));
    await expect(convertQuoteToInvoice({ tenantId: T, userId: USER, quote: q })).rejects.toThrow("injected");
    await convertQuoteToInvoice({ tenantId: T, userId: USER, quote: await SalesQuotation.findById(q._id) });
    expect(await counts()).toEqual({ invoices: 1, journals: 1 });
  });

  it("caller: POST /api/sales/quotes/[id]/convert-to-invoice returns 201 and posts once", async () => {
    const q = await quote();
    const { POST } = await import("@/app/api/sales/quotes/[id]/convert-to-invoice/route");
    const res = await POST(makeRequest(`http://localhost/api/sales/quotes/${q._id}/convert-to-invoice`, { method: "POST" }), { params: Promise.resolve({ id: String(q._id) }) } as any);
    expect(res.status).toBe(201);
    expect(await counts()).toEqual({ invoices: 1, journals: 1 });
  });

  it("caller: pipeline createInvoiceForOrder, also under concurrency, creates one invoice and one journal", async () => {
    const o = await SaleOrder.create({ tenantId: T, header: { name: "SO-C40", partnerId: customer._id }, orderLines: [{ name: "Watch", productQty: 1, priceUnit: 1000, taxRate: 18, priceSubtotal: 1000 }], totals: { amountUntaxed: 1000, amountTax: 180, amountTotal: 1180 } });
    const copies = await Promise.all([SaleOrder.findById(o._id), SaleOrder.findById(o._id)]);
    const results = await Promise.allSettled(copies.map((order) => createInvoiceForOrder({ tenantId: T, userId: USER, order })));
    expect(results.some((r) => r.status === "fulfilled")).toBe(true);
    expect(await counts()).toEqual({ invoices: 1, journals: 1 });
  });
});
