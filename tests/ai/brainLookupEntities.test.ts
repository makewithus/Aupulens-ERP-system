/**
 * The real tool definitions over stubbed models, so no database is needed: what each query asks for, and what comes back.
 * Real-database coverage of the same engine is in brainRetrieval.testdb.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import mongoose from "mongoose";

const h = vi.hoisted(() => ({ report: vi.fn() }));
vi.mock("@/lib/accounting/reports", async (original) => ({ ...(await original<object>()), buildPostedJournalReport: h.report }));

import { finance } from "@/lib/ai/brain/modules/finance";
import { inventory } from "@/lib/ai/brain/modules/inventory";
import { crm } from "@/lib/ai/brain/modules/crm";
import { lookupTool } from "@/lib/ai/brain/lookup";
import { toolModule, READ_TOOLS, allowlistArgs } from "@/lib/ai/brain/catalogue";
import Invoice from "@/models/finance/Invoice";
import Expense from "@/models/finance/Expense";
import Asset from "@/models/finance/Asset";
import Customer from "@/models/sales/Customer";
import InventoryItem from "@/models/inventory/InventoryItem";
import Product from "@/models/inventory/Product";
import * as metrics from "@/lib/inventory/summaryMetrics";
import Batch from "@/models/inventory/Batch";
import InventoryOrder from "@/models/inventory/InventoryOrder";
import CrmContact from "@/models/crm/Contact";

const scope = { tenantId: "tenant-a", userId: "u1", role: "finance" } as any;
const chain = (rows: unknown[], seen?: (filter: any) => void) => (filter?: any) => {
  seen?.(filter);
  const q: any = { select: () => q, sort: () => q, skip: () => q, limit: () => q, maxTimeMS: () => q, lean: async () => rows };
  return q;
};
const stubCount = (model: any, n: number, seen?: (filter: any) => void) => vi.spyOn(model, "countDocuments").mockImplementation(((filter: any) => { seen?.(filter); return { maxTimeMS: async () => n }; }) as any);
const stubAggregate = (model: any, rows: unknown[], seen?: (pipeline: any[]) => void) => vi.spyOn(model, "aggregate").mockImplementation(((pipeline: any[]) => { seen?.(pipeline); return { option: async () => rows }; }) as any);
const bills = finance.read!.bill_expense_asset_lookup;
const run = (tool: any, args: object) => tool.run(allowlistArgs(args, tool.spec.parameters), scope) as Promise<any>;

afterEach(() => vi.restoreAllMocks());

describe("vendor bills, expenses and assets", () => {
  it("is a finance tool, so the finance role gate applies", () => expect(toolModule("bill_expense_asset_lookup")).toBe("finance"));

  it("reads only this workspace's vendor bills, never customer invoices", async () => {
    let filter: any;
    stubCount(Invoice, 0, (f) => (filter = f));
    vi.spyOn(Invoice, "find").mockImplementation(chain([]) as any);
    await run(bills, { entity: "vendor_bill", tenantId: "tenant-b" });
    expect(filter).toMatchObject({ tenantId: "tenant-a", moveType: "in_invoice" });
  });

  it("a caller can't reach another workspace through a tool argument", () => {
    expect(allowlistArgs({ entity: "expense", tenantId: "tenant-b" }, bills.spec.parameters)).toEqual({ entity: "expense" });
  });

  it("open bills total the outstanding balance, on the same definition as finance_position", async () => {
    let pipeline: any[] = [];
    stubAggregate(Invoice, [{ sum: 1500, total: 2 }], (p) => (pipeline = p));
    const result = await run(bills, { entity: "vendor_bill", status: "open", operation: "sum" });
    expect(result).toMatchObject({ total: 2, sum: 1500 });
    expect(pipeline[0].$match.paymentState.$in).toEqual(["not_paid", "partial", "overdue"]);
    expect(pipeline[0].$match.state.$nin).toEqual(expect.arrayContaining(["draft", "cancelled", "rejected"]));
    expect(pipeline[1].$group.sum.$sum).toEqual({ $ifNull: ["$amountResidual", 0] });
  });

  it("overdue uses the due date; a stored status is still accepted", async () => {
    let filter: any;
    stubCount(Invoice, 0, (f) => (filter = f));
    vi.spyOn(Invoice, "find").mockImplementation(chain([]) as any);
    await run(bills, { entity: "vendor_bill", status: "overdue" });
    expect(filter.dueDate.$lt).toBeInstanceOf(Date);
    await run(bills, { entity: "vendor_bill", status: "posted" });
    expect(filter.state).toBe("posted");
  });

  it("names the supplier and returns only approved fields", async () => {
    const supplier = new mongoose.Types.ObjectId();
    stubCount(Invoice, 1);
    vi.spyOn(Invoice, "find").mockImplementation(chain([{ _id: new mongoose.Types.ObjectId(), name: "BILL/1", amountTotal: 100, partnerId: supplier, tenantId: "tenant-a", migrationVendorSourceId: "hidden" }]) as any);
    vi.spyOn(Customer, "find").mockImplementation(chain([{ _id: supplier, header: { name: "Sharma Steel" } }]) as any);
    const { rows } = await run(bills, { entity: "vendor_bill" });
    expect(rows[0]).toMatchObject({ number: "BILL/1", total: 100, supplierName: "Sharma Steel" });
    expect(JSON.stringify(rows)).not.toMatch(/hidden|tenant-a/);
  });

  it("filters and totals expenses by their own date and amount", async () => {
    let pipeline: any[] = [];
    stubAggregate(Expense, [{ sum: 700, total: 3 }], (p) => (pipeline = p));
    await run(bills, { entity: "expense", status: "approved", dateFrom: "2026-10-01", dateTo: "2026-10-31", operation: "sum" });
    expect(pipeline[0].$match).toMatchObject({ tenantId: "tenant-a", status: "approved" });
    expect(pipeline[0].$match.expenseDate.$gte.toISOString()).toBe("2026-09-30T18:30:00.000Z");
    expect(pipeline[1].$group.sum.$sum).toBe("$total");
  });

  it("returns only approved fields: no expense notes or chatter, no asset ledger links", async () => {
    stubCount(Expense, 1);
    vi.spyOn(Expense, "find").mockImplementation(chain([{ _id: new mongoose.Types.ObjectId(), description: "Taxi", total: 500, notes: "private note", chatter: [{ body: "private chat" }] }]) as any);
    expect(JSON.stringify((await run(bills, { entity: "expense" })).rows)).not.toContain("private");
    stubCount(Asset, 1);
    vi.spyOn(Asset, "find").mockImplementation(chain([{ _id: new mongoose.Types.ObjectId(), name: "Lathe", originalValue: 90000, accounts: { assetAccountId: "ledger-link" } }]) as any);
    const { rows } = await run(bills, { entity: "asset" });
    expect(rows[0]).toMatchObject({ name: "Lathe", purchaseValue: 90000 });
    expect(JSON.stringify(rows)).not.toContain("ledger-link");
  });
});

describe("batches, orders, reorder items and contacts", () => {
  const stock = inventory.read!.inventory_lookup;

  it("reorder compares each item's quantity with its own level", async () => {
    let filter: any;
    stubCount(InventoryItem, 0, (f) => (filter = f));
    vi.spyOn(InventoryItem, "find").mockImplementation(chain([]) as any);
    await run(stock, { entity: "item", status: "reorder" });
    expect(filter).toMatchObject({ tenantId: "tenant-a", $expr: { $lte: ["$quantity", "$reorderLevel"] } });
  });

  it("date filters on batches mean expiry", async () => {
    let filter: any;
    stubCount(Batch, 0, (f) => (filter = f));
    vi.spyOn(Batch, "find").mockImplementation(chain([]) as any);
    await run(stock, { entity: "batch", dateTo: "2026-12-31" });
    expect(filter.expiryDate.$lte).toBeInstanceOf(Date);
  });

  it("inventory orders leave out customer email and address", async () => {
    stubCount(InventoryOrder, 1);
    vi.spyOn(InventoryOrder, "find").mockImplementation(chain([{ _id: new mongoose.Types.ObjectId(), orderNumber: "IO-1", customerName: "Acme", customerEmail: "a@b.c", shippingAddress: "1 Road" }]) as any);
    const { rows } = await run(stock, { entity: "inventory_order" });
    expect(rows[0]).toMatchObject({ number: "IO-1", customer: "Acme" });
    expect(JSON.stringify(rows)).not.toMatch(/a@b\.c|1 Road/);
  });

  it("contacts are found by name across first and last name, inside the workspace", async () => {
    let filter: any;
    stubCount(CrmContact, 0, (f) => (filter = f));
    vi.spyOn(CrmContact, "find").mockImplementation(chain([]) as any);
    await run(crm.read!.crm_lookup, { entity: "contact", name: "Meera Shah" });
    expect(filter.tenantId).toBe("tenant-a");
    expect(JSON.stringify(filter)).toContain("last_name");
  });
});

describe("a linked name that fits several records", () => {
  const acme = new mongoose.Types.ObjectId(), acmeFoods = new mongoose.Types.ObjectId();
  const records = { schema: { path: () => undefined }, countDocuments: vi.fn(), find: vi.fn(), aggregate: vi.fn() };
  const target = { find: vi.fn() };
  const tool = lookupTool("t", "d", { doc: { model: records as any, search: ["name"], amountField: "amount", fields: { name: "name" }, links: { customerId: "customerId" } } }, { customerId: { model: target as any, search: ["header.name"] } });
  let filter: any;
  const ask = (name: string, operation = "list") => tool.run({ entity: "doc", operation, linkedTo: { field: "customerId", name } }, scope) as Promise<any>;

  beforeEach(() => {
    target.find.mockImplementation((f: any) => { expect(f.tenantId).toBe("tenant-a"); return chain([{ _id: acme, header: { name: "Acme Trading" } }, { _id: acmeFoods, header: { name: "Acme Foods" } }])(); });
    records.countDocuments.mockImplementation((f: any) => { filter = f; return { maxTimeMS: async () => 0 }; });
    records.find.mockImplementation(chain([]));
    records.aggregate.mockImplementation((p: any[]) => { filter = p[0].$match; return { option: async () => [{ _id: null, sum: 5000, total: 2, count: 2, amount: 5000 }] }; });
  });

  it("says the result combines them", async () => {
    const result = await ask("Acme");
    expect(result.note).toContain('"Acme" matched 2 different records (Acme Trading, Acme Foods)');
    expect(filter.customerId.$in).toEqual([acme, acmeFoods]);
  });

  it.each(["sum", "count", "group"])("says so on %s too, where a merged figure misleads most", async (operation) => {
    const result = await tool.run({ entity: "doc", operation, groupBy: "customerId", linkedTo: { field: "customerId", name: "Acme" } }, scope) as any;
    expect(result.note).toContain("different records");
  });

  it("an exact name means that record alone, with no note", async () => {
    const result = await ask("acme foods ");
    expect(filter.customerId.$in).toEqual([acmeFoods]);
    expect(result.note).toBeUndefined();
  });
});

describe("financial_summary dates", () => {
  const empty = { total: 0 };
  beforeEach(() => h.report.mockResolvedValue({ totals: { debit: 0, credit: 0, balanced: true }, activity: { postedEntryCount: 0, latestPostedDate: null }, asset: empty, liability: empty, equity: empty, income: empty, expense: empty }));

  it("uses India calendar days at both ends", async () => {
    await READ_TOOLS.financial_summary.run({ dateFrom: "2026-10-01", dateTo: "2026-10-31" }, scope);
    const { startDate, endDate, endDateTimeZone } = h.report.mock.calls[0][0];
    expect(startDate.toISOString()).toBe("2026-09-30T18:30:00.000Z");
    expect(endDate.toISOString()).toBe("2026-10-31T00:00:00.000Z");
    expect(endDateTimeZone).toBe("Asia/Kolkata");
  });

  it("refuses a date that isn't a real day rather than reporting all time", async () => {
    h.report.mockClear();
    expect(await READ_TOOLS.financial_summary.run({ dateFrom: "April 2026" }, scope)).toEqual({ error: expect.stringContaining("YYYY-MM-DD") });
    expect(h.report).not.toHaveBeenCalled();
  });

  it("shows no data, not zero, when nothing was posted in the period", async () => {
    const [row] = (await READ_TOOLS.financial_summary.run({}, scope) as any).rows;
    expect(row.postedEntries).toBe(0);
    for (const field of ["debitTotal", "creditTotal", "assetTotal", "liabilityTotal", "equityTotal", "incomeTotal", "expenseTotal", "balanced"]) expect(row[field]).toBeNull();
  });

  it("keeps a real zero when entries were posted", async () => {
    h.report.mockResolvedValueOnce({ totals: { debit: 500, credit: 500, balanced: true }, activity: { postedEntryCount: 3, latestPostedDate: null }, asset: { total: 500 }, liability: empty, equity: empty, income: empty, expense: empty });
    const [row] = (await READ_TOOLS.financial_summary.run({}, scope) as any).rows;
    expect(row.expenseTotal).toBe(0);
    expect(row.balanced).toBe(true);
  });
});

describe("pending inventory orders", () => {
  const stock = inventory.read!.inventory_lookup;
  /** `pending` of the workspace's orders await approval, out of `all`. */
  const orders = (pending: number, all: number, filters: any[] = []) => {
    vi.spyOn(InventoryOrder, "countDocuments").mockImplementation(((f: any) => { filters.push(f); return { maxTimeMS: async () => (f.status ? pending : all) }; }) as any);
    vi.spyOn(InventoryOrder, "find").mockImplementation(chain([]) as any);
  };

  it("means awaiting approval only, in this workspace, and says when no orders exist at all", async () => {
    const filters: any[] = [];
    orders(0, 0, filters);
    const r = await run(stock, { entity: "inventory_order", status: "pending" });
    expect(filters[0]).toMatchObject({ tenantId: "tenant-a", status: "pending_approval" });
    expect(filters[1]).toEqual({ tenantId: "tenant-a" });
    expect(r.total).toBe(0);
    expect(r.note).toMatch(/No inventory order records exist/);
    expect(r.note).toMatch(/none are awaiting approval/);
    expect(r.note).not.toContain("pending_approval");
  });

  it("says none await approval when orders exist in other statuses", async () => {
    orders(0, 3);
    expect((await run(stock, { entity: "inventory_order", status: "pending" })).note).toMatch(/None of the 3 inventory order records are awaiting approval/);
  });

  it("adds no note when some are awaiting approval", async () => {
    orders(2, 5);
    const r = await run(stock, { entity: "inventory_order", status: "pending" });
    expect(r.total).toBe(2);
    expect(r.note).toBeUndefined();
  });

  it("treats the stored status the same way, and leaves other statuses exact", async () => {
    const filters: any[] = [];
    orders(0, 0, filters);
    expect((await run(stock, { entity: "inventory_order", status: "pending_approval" })).note).toMatch(/none are awaiting approval/);
    filters.length = 0;
    const approved = await run(stock, { entity: "inventory_order", status: "approved" });
    expect(filters[0].status).toBe("approved");
    expect(approved.note).toBeUndefined();
  });
});

describe("inventory_summary", () => {
  it("counts inventory items in this workspace beside the unchanged product figures", async () => {
    vi.spyOn(metrics, "inventoryMetrics").mockResolvedValue({ productCount: 0, totalValue: 0, lowStockCount: 0, lowestStock: [] } as any);
    vi.spyOn(Product, "find").mockImplementation(chain([]) as any);
    let filter: any;
    stubCount(InventoryItem, 20, (f) => (filter = f));
    const [row] = (await run(inventory.read!.inventory_summary, {})).rows;
    expect(filter).toEqual({ tenantId: "tenant-a" });
    expect(row).toMatchObject({ productCount: 0, inventoryItemCount: 20, stockValue: 0, lowStockCount: 0 });
  });
});

describe("a group", () => {
  it("reports how many records it covers, not how many groups", async () => {
    stubAggregate(Invoice, [{ _id: "in_production", count: 2, amount: 55 }, { _id: "draft", count: 2, amount: 30 }, { _id: "done", count: 2, amount: 25 }, { _id: "qc_passed", count: 1, amount: 20 }]);
    const tool = lookupTool("t", "d", { doc: { model: Invoice, search: ["name"], statusField: "state", amountField: "amountTotal", fields: { number: "name" } } });
    const r = await tool.run({ entity: "doc", operation: "group", groupBy: "status" }, scope) as any;
    expect(r.total).toBe(7);
    expect(r.rows).toHaveLength(4);
    expect(r.sum).toBe(130);
    expect(r.truncated).toBe(false);
  });
});

describe("a date a lookup can't use", () => {
  const tool = () => lookupTool("t", "d", { dated: { model: Invoice, search: ["name"], dateField: "invoiceDate", fields: { number: "name" } }, undated: { model: Invoice, search: ["name"], fields: { number: "name" } } });

  it("is refused rather than silently widening the answer to all time", async () => {
    expect(await tool().run({ entity: "dated", dateFrom: "April 2026" }, scope)).toEqual({ error: expect.stringContaining("YYYY-MM-DD") });
  });

  it("is refused on a record type with no date to filter by", async () => {
    expect(await tool().run({ entity: "undated", dateFrom: "2026-04-01" }, scope)).toEqual({ error: expect.stringContaining("can't be filtered by date") });
  });
});
