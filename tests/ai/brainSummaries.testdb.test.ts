/**
 * The four Phase 3 summary tools on a real, disposable MongoDB, through the same gate the Brain uses: correct figures,
 * real zero versus no data, nothing from another workspace, and each role refused or allowed as its module says.
 * Skipped unless QA_RUN_DB_TESTS=1 (see "Disposable MongoDB" in the handoff).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";

import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import CrmOpportunity from "@/models/crm/Opportunity";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Customer from "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Invoice from "@/models/finance/Invoice";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import Product from "@/models/inventory/Product";
import Stock from "@/models/inventory/Stock";
import { runReadTool } from "@/lib/ai/brain/catalogue";
import { summaryReply } from "@/lib/ai/brain/summaryReplies";
import { inventoryMetrics } from "@/lib/inventory/summaryMetrics";

const run = process.env.QA_RUN_DB_TESTS === "1";
const oid = () => new mongoose.Types.ObjectId();
const raw = (model: any, doc: object) => model.collection.insertOne(doc);
const ALPHA = "tenant-alpha", BRAVO = "tenant-bravo", EMPTY = "tenant-empty", ZERO = "tenant-zero";
const read = async (tool: string, tenantId = ALPHA, role = "admin") => ((await runReadTool(tool, {}, { tenantId, userId: "u1", role } as any)) as any).rows[0];
const past = new Date(Date.now() - 10 * 864e5), future = new Date(Date.now() + 10 * 864e5);

describe.skipIf(!run)("summary tools on a real database", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);

    for (const t of [ALPHA, BRAVO, EMPTY, ZERO]) await Organization.create({ name: `Org ${t}`, subdomain: t, ownerUserId: oid(), tier: "enterprise" });

    for (const [stage, amount] of [["Prospecting", 100], ["Negotiation", 200], ["Negotiation", 50], ["Closed Won", 1000], ["Closed Lost", 5000]] as const) {
      await raw(CrmOpportunity, { tenantId: ALPHA, deal_name: "D", stage, amount });
    }
    await raw(CrmOpportunity, { tenantId: BRAVO, deal_name: "F", stage: "Negotiation", amount: 999999 });

    const vendor = oid(), foreign = oid();
    await raw(Customer, { _id: vendor, tenantId: ALPHA, header: { name: "Vendor Alpha" } });
    await raw(Customer, { _id: foreign, tenantId: BRAVO, header: { name: "Vendor Bravo" } });
    const po = (name: string, status: string, total: number, partnerId?: unknown) => ({ tenantId: ALPHA, name, status, partnerId, totals: { amountTotal: total } });
    await raw(PurchaseOrder, po("P1", "approved", 300, vendor));
    await raw(PurchaseOrder, po("P2", "posted", 200, vendor));
    await raw(PurchaseOrder, po("P3", "approved", 70, foreign)); // holds another workspace's vendor: never named
    await raw(PurchaseOrder, po("P4", "draft", 30));
    await raw(PurchaseOrder, { ...po("P5", "approved", 999999, foreign), tenantId: BRAVO });

    await raw(SalesInvoice, { number: "S0", tenantId: ALPHA, status: "overdue", totalAmount: 1000, payments: [{ amount: 400 }], dueDate: past });
    await raw(SalesInvoice, { number: "S1", tenantId: ALPHA, status: "saved", totalAmount: 500, dueDate: future });
    await raw(SalesInvoice, { number: "S2", tenantId: ALPHA, status: "paid", totalAmount: 900, payments: [{ amount: 900 }], dueDate: past });
    await raw(SalesInvoice, { number: "S3", tenantId: ALPHA, status: "draft", totalAmount: 7777, dueDate: past });
    await raw(SalesInvoice, { number: "S4", tenantId: BRAVO, status: "saved", totalAmount: 999999, dueDate: past });
    await raw(SalesInvoice, { number: "S5", tenantId: ZERO, status: "paid", totalAmount: 100, payments: [{ amount: 100 }], dueDate: past });

    const bill = (name: string, tenantId: string, state: string, paymentState: string, amountResidual: number, moveType = "in_invoice") => ({ tenantId, name, moveType, state, paymentState, amountResidual });
    await raw(Invoice, bill("B1", ALPHA, "posted", "not_paid", 250));
    await raw(Invoice, bill("B2", ALPHA, "draft", "not_paid", 8888)); // a draft bill isn't a liability
    await raw(Invoice, bill("B3", ALPHA, "posted", "paid", 0));
    await raw(Invoice, bill("B4", BRAVO, "posted", "not_paid", 999999));
    await raw(Invoice, bill("B5", ZERO, "posted", "paid", 0));
    await raw(Invoice, bill("F1", ALPHA, "posted", "not_paid", 40, "out_invoice"));

    const cash = oid(), income = oid();
    await raw(Account, { _id: cash, tenantId: ALPHA, name: "Bank", code: "1000", account_type: "asset_cash", internal_group: "asset" });
    await raw(Account, { _id: income, tenantId: ALPHA, name: "Sales", code: "4000", account_type: "income", internal_group: "income" });
    await raw(JournalEntry, { tenantId: ALPHA, status: "posted", header: { name: "J1", date: past }, lineIds: [{ accountId: cash, debit: 750, credit: 0 }, { accountId: income, debit: 0, credit: 750 }] });

    const low = oid(), plenty = oid(), foreignProduct = oid();
    await raw(Product, { _id: low, tenantId: ALPHA, header: { name: "Widget" }, tab_general_information: { standard_price: 10 } });
    await raw(Product, { _id: plenty, tenantId: ALPHA, header: { name: "Gadget" }, tab_general_information: { standard_price: 2 } });
    await raw(Product, { _id: foreignProduct, tenantId: BRAVO, header: { name: "Secret" }, tab_general_information: { standard_price: 1 } });
    await raw(Stock, { tenantId: ALPHA, product: low, quantity: 2 });
    await raw(Stock, { tenantId: ALPHA, product: low, quantity: 1 }); // per product, across rows
    await raw(Stock, { tenantId: ALPHA, product: plenty, quantity: 50 });
    await raw(Stock, { tenantId: BRAVO, product: foreignProduct, quantity: 1 });
  }, 60_000);

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("pipeline: open deals by stage, closed excluded, own workspace only", async () => {
    expect(await read("pipeline_summary")).toMatchObject({
      openCount: 3, openValue: 350, closedWonCount: 1, closedLostCount: 1,
      stages: [{ stage: "Negotiation", count: 2, value: 250 }, { stage: "Prospecting", count: 1, value: 100 }],
    });
  });

  it("purchase orders: totals by status and vendor; unlinked and foreign vendors are not named", async () => {
    const r = await read("purchase_order_summary");
    expect(r).toMatchObject({ totalCount: 4, totalValue: 600, unlinkedCount: 2, unlinkedValue: 100, vendors: [{ vendor: "Vendor Alpha", count: 2, value: 500 }] });
    expect(r.statuses).toEqual([{ status: "approved", count: 2, value: 370 }, { status: "posted", count: 1, value: 200 }, { status: "draft", count: 1, value: 30 }]);
    expect(JSON.stringify(r)).not.toContain("Bravo");
  });

  it("finance: real figures from each source, never summed, ledger shown apart", async () => {
    expect(await read("finance_position")).toMatchObject({
      cash: 750, receivables: 1100, receivableInvoices: 2, overdueReceivables: 600, overdueInvoices: 1,
      financeInvoiceReceivables: 40, financeInvoices: 1, payables: 250, payableBills: 1, ledgerReceivables: null, ledgerPayables: null,
    });
  });

  it("finance: no data is null, a settled book is a real zero", async () => {
    expect(await read("finance_position", EMPTY)).toMatchObject({ cash: null, receivables: null, payables: null, financeInvoiceReceivables: null, ledgerReceivables: null });
    expect(await read("finance_position", ZERO)).toMatchObject({ cash: null, receivables: 0, payables: 0 });
  });

  it("finance reply never turns missing data into ₹0", async () => {
    const empty = summaryReply("finance_position", await read("finance_position", EMPTY));
    expect(empty).toContain("no posted cash activity");
    expect(empty).not.toMatch(/₹\s*0/);
    expect(summaryReply("finance_position", await read("finance_position"))).toMatch(/₹1,100[\s\S]*separate record[\s\S]*ledger differs/);
  });

  it("inventory: same figures as the dashboard's shared function, low stock named, own workspace only", async () => {
    const r = await read("inventory_summary");
    expect(r).toMatchObject({ productCount: 2, stockValue: 130, lowStockCount: 1, lowStockThreshold: 5, lowestProducts: [{ name: "Widget", onHand: 3 }] });
    const shared = await inventoryMetrics(ALPHA);
    expect([shared.productCount, shared.totalValue, shared.lowStockCount]).toEqual([r.productCount, r.stockValue, r.lowStockCount]);
  });

  it.each([
    ["finance_position", "finance", true], ["finance_position", "sales", false], ["finance_position", "inventory", false],
    ["purchase_order_summary", "finance", true], ["purchase_order_summary", "crm", false],
    ["pipeline_summary", "crm", true], ["pipeline_summary", "sales", true], ["pipeline_summary", "finance", false],
    ["inventory_summary", "inventory", true], ["inventory_summary", "hr", false],
  ])("%s for role %s: allowed %s", async (tool, role, allowed) => {
    const call = read(tool, ALPHA, role);
    if (allowed) await expect(call).resolves.toBeTruthy();
    else await expect(call).rejects.toThrow();
  });

  it("crm_lookup understands open as a business grouping, and counts agree with pipeline_summary", async () => {
    const open = (await runReadTool("crm_lookup", { entity: "opportunity", operation: "count", status: "open" }, { tenantId: ALPHA, userId: "u1", role: "admin" } as any)) as any;
    expect(open.total).toBe((await read("pipeline_summary")).openCount);
    const exact = (await runReadTool("crm_lookup", { entity: "opportunity", operation: "count", status: "negotiation" }, { tenantId: ALPHA, userId: "u1", role: "admin" } as any)) as any;
    expect(exact.total).toBe(2);
  });

  it("purchase_lookup's open grouping leaves out finished orders only", async () => {
    await raw(PurchaseOrder, { tenantId: ALPHA, name: "P6", status: "cancelled", totals: { amountTotal: 1 } });
    const open = (await runReadTool("purchase_lookup", { entity: "purchase_order", operation: "count", status: "open" }, { tenantId: ALPHA, userId: "u1", role: "admin" } as any)) as any;
    expect(open.total).toBe(4);
    await PurchaseOrder.collection.deleteOne({ tenantId: ALPHA, name: "P6" });
  });

  it("refuses a call without a workspace", async () => {
    await expect(read("finance_position", "")).rejects.toThrow(/Workspace/);
  });
});
