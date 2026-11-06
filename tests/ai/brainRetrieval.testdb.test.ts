/**
 * The shared lookup engine on a real, disposable MongoDB: group, rank, page and name linked records, in every module that
 * uses it, without leaving the workspace. Called through runReadTool, the same gate the planner uses.
 * Skipped unless QA_RUN_DB_TESTS=1 (see "Disposable MongoDB" in the handoff).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import Customer from "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import SalesQuotation from "@/models/sales/SalesQuotation";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import JournalEntry from "@/models/finance/JournalEntry";
import CrmOpportunity from "@/models/crm/Opportunity";
import CrmAccount from "@/models/crm/Account";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import Invoice from "@/models/finance/Invoice";
import Expense from "@/models/finance/Expense";
import Asset from "@/models/finance/Asset";
import Account from "@/models/finance/Account";
import User from "@/models/auth/User";
import CrmContact from "@/models/crm/Contact";
import Batch from "@/models/inventory/Batch";
import InventoryOrder from "@/models/inventory/InventoryOrder";
import InventoryItem from "@/models/inventory/InventoryItem";
import { runReadTool, allowlistArgs, READ_TOOLS } from "@/lib/ai/brain/catalogue";

const run = process.env.QA_RUN_DB_TESTS === "1";
const oid = () => new mongoose.Types.ObjectId();
const raw = (model: any, doc: object) => model.collection.insertOne(doc);
const ALPHA = "tenant-alpha", BRAVO = "tenant-bravo";
const read = async (tool: string, args: object, tenantId = ALPHA, role = "admin") =>
  (await runReadTool(tool, allowlistArgs(args, READ_TOOLS[tool].spec.parameters), { tenantId, userId: "u1", role } as any)) as any;
const past = new Date("2026-01-10T00:00:00.000Z"), future = new Date("2099-01-01T00:00:00.000Z");

describe.skipIf(!run)("shared lookup engine on a real database", () => {
  const acme = oid(), zenith = oid(), foreign = oid();

  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    for (const t of [ALPHA, BRAVO]) await Organization.create({ name: t, subdomain: t, ownerUserId: oid(), tier: "enterprise", subscriptionStatus: "active" });
    await raw(Customer, { _id: acme, tenantId: ALPHA, header: { name: "Acme" } });
    await raw(Customer, { _id: zenith, tenantId: ALPHA, header: { name: "Zenith" } });
    await raw(Customer, { _id: foreign, tenantId: BRAVO, header: { name: "Bravo Secret" } });

    const invoice = (n: number, customerId: unknown, total: number, status: string, dueDate: Date, invoiceDate: string, paid = 0) =>
      raw(SalesInvoice, { number: `INV-${n}`, tenantId: ALPHA, customerId, totalAmount: total, status, dueDate, invoiceDate: new Date(invoiceDate), payments: paid ? [{ amount: paid }] : [] });
    await invoice(1, acme, 1000, "overdue", past, "2026-01-01T00:00:00.000Z", 400); // owes 600
    await invoice(2, zenith, 500, "saved", past, "2026-01-02T00:00:00.000Z"); // owes 500
    await invoice(3, zenith, 300, "saved", future, "2026-01-31T18:30:00.000Z"); // owes 300, 1 Feb in IST
    await invoice(4, acme, 9000, "paid", past, "2026-02-01T00:00:00.000Z", 9000);
    await invoice(5, foreign, 700, "saved", past, "2026-02-02T00:00:00.000Z"); // holds another workspace's customer
    await raw(SalesInvoice, { number: "INV-B", tenantId: BRAVO, customerId: foreign, totalAmount: 999999, status: "saved", dueDate: past, invoiceDate: past });

    for (let i = 1; i <= 12; i++) await raw(SalesQuotation, { quoteNumber: `QUO-${i}`, tenantId: ALPHA, customerId: acme, totalAmount: i * 10, status: "draft", quoteDate: new Date(2026, 0, i) });

    const account = oid();
    await raw(CrmAccount, { _id: account, tenantId: ALPHA, company_name: "Nimbus" });
    for (const [stage, amount] of [["Negotiation", 100], ["Negotiation", 50], ["Closed Won", 900]] as const) await raw(CrmOpportunity, { tenantId: ALPHA, deal_name: "D", stage, amount, account_id: account });
    await raw(PurchaseOrder, { tenantId: ALPHA, name: "P1", status: "approved", partnerId: acme, dateOrder: past, totals: { amountTotal: 400 } });
    await raw(PurchaseOrder, { tenantId: ALPHA, name: "P2", status: "posted", dateOrder: past, totals: { amountTotal: 100 } }); // no vendor
    await raw(JournalEntry, { tenantId: ALPHA, status: "posted", header: { name: "J1", date: past }, lineIds: [{ partnerId: acme, debit: 1 }, { partnerId: zenith, credit: 1 }], totals: { amountTotal: 1 } });
  }, 60_000);

  afterAll(async () => {
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  describe("group", () => {
    it("ranks customers by what they still owe, from outstanding balances, never naming another workspace", async () => {
      const r = await read("sales_lookup", { entity: "invoice", operation: "group", groupBy: "customerId", status: "unpaid" });
      expect(r.rows.map((g: any) => [g.group, g.count, g.amount])).toEqual([["Zenith", 2, 800], ["Not linked", 1, 700], ["Acme", 1, 600]]);
      expect(r.sum).toBe(2100);
      expect(JSON.stringify(r)).not.toContain("Secret");
    });

    it("overdue is by due date, and its total matches B01's logic", async () => {
      const r = await read("sales_lookup", { entity: "invoice", operation: "sum", status: "overdue" });
      expect([r.total, r.sum]).toEqual([3, 1800]);
    });

    it("breaks down by IST month, oldest first", async () => {
      const r = await read("sales_lookup", { entity: "invoice", operation: "group", groupBy: "month" });
      expect(r.rows.map((g: any) => [g.group, g.count])).toEqual([["2026-01", 2], ["2026-02", 3]]); // INV-3 is 1 Feb in IST
    });

    it("works in other modules with no module code", async () => {
      const pipeline = await read("crm_lookup", { entity: "opportunity", operation: "group", groupBy: "status" });
      expect(pipeline.rows[0]).toMatchObject({ group: "Closed Won", count: 1, amount: 900 });
      const open = await read("crm_lookup", { entity: "opportunity", operation: "group", groupBy: "accountId", status: "open" });
      expect(open.rows).toEqual([expect.objectContaining({ group: "Nimbus", count: 2, amount: 150 })]);
      const vendors = await read("purchase_lookup", { entity: "purchase_order", operation: "group", groupBy: "supplierId" });
      expect(vendors.rows.map((g: any) => [g.group, g.amount])).toEqual([["Acme", 400], ["Not linked", 100]]);
    });

    it("a record type with no amount still counts", async () => {
      const r = await read("crm_lookup", { entity: "lead", operation: "group", groupBy: "status" });
      expect(r.rows).toEqual([]);
      expect(r.sum).toBeUndefined();
    });

    it("refuses a grouping that doesn't exist, and one that would double count", async () => {
      expect((await read("sales_lookup", { entity: "invoice", operation: "group", groupBy: "supplierId" })).error).toBeTruthy();
      expect((await read("sales_lookup", { entity: "invoice", operation: "group" })).error).toMatch(/status, month, customerId/);
      expect((await read("journal_lookup", { entity: "journal_entry", operation: "group", groupBy: "partnerId" })).error).toMatch(/can't be grouped/);
    });

    it("stays in the workspace", async () => {
      const r = await read("sales_lookup", { entity: "invoice", operation: "group", groupBy: "status" }, BRAVO);
      expect(r.rows).toEqual([expect.objectContaining({ count: 1, amount: 999999 })]);
    });

    it("the role gate is unchanged", async () => {
      await expect(read("sales_lookup", { entity: "invoice", operation: "group", groupBy: "status" }, ALPHA, "hr")).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    });
  });

  describe("list", () => {
    it("names linked records from the workspace only", async () => {
      const r = await read("sales_lookup", { entity: "invoice", status: "unpaid", sortBy: "largest" });
      const by = Object.fromEntries(r.rows.map((x: any) => [x.number, x.customerName]));
      expect(by).toEqual({ "INV-1": "Acme", "INV-5": undefined, "INV-2": "Zenith", "INV-3": "Zenith" });
      expect(JSON.stringify(r)).not.toContain("Secret");
    });

    it("sorts by amount and date", async () => {
      expect((await read("sales_lookup", { entity: "quote", sortBy: "largest" })).rows[0].number).toBe("QUO-12");
      expect((await read("sales_lookup", { entity: "quote", sortBy: "smallest" })).rows[0].number).toBe("QUO-1");
      expect((await read("sales_lookup", { entity: "quote", sortBy: "oldest" })).rows[0].number).toBe("QUO-1");
    });

    it("pages past the first 10 and says when it is done", async () => {
      const first = await read("sales_lookup", { entity: "quote", sortBy: "smallest" });
      expect([first.rows.length, first.total, first.truncated]).toEqual([10, 12, true]);
      const next = await read("sales_lookup", { entity: "quote", sortBy: "smallest", offset: 10 });
      expect(next.rows.map((x: any) => x.number)).toEqual(["QUO-11", "QUO-12"]);
      expect(next.truncated).toBe(false);
    });

    it("a nonsense sort or offset keeps the normal order", async () => {
      const r = await read("sales_lookup", { entity: "quote", sortBy: "sideways", offset: -5 });
      expect(r.rows.length).toBe(10);
    });
  });

  describe("B27: the workspace can't be changed from a request", () => {
    const run = (tool: string, args: object) => READ_TOOLS[tool].run(args as any, { tenantId: ALPHA, userId: "u1", role: "admin" } as any) as Promise<any>;

    it.each([
      ["a list", { entity: "invoice" }],
      ["a count", { entity: "invoice", operation: "count" }],
      ["a sum", { entity: "invoice", operation: "sum" }],
      ["a group", { entity: "invoice", operation: "group", groupBy: "status" }],
      ["a later page", { entity: "invoice", offset: 2 }],
    ])("%s ignores a tenantId in the arguments, even without the allowlist", async (_name, args) => {
      const own = await run("sales_lookup", args);
      const forged = await run("sales_lookup", { ...args, tenantId: BRAVO, filter: { tenantId: BRAVO } });
      expect(JSON.stringify(forged)).toBe(JSON.stringify(own));
      expect(JSON.stringify(forged)).not.toContain("999999");
    });

    it("the allowlist strips tenant fields before any tool sees them", () => {
      expect(allowlistArgs({ entity: "invoice", tenantId: BRAVO, query: { tenantId: BRAVO } }, READ_TOOLS.sales_lookup.spec.parameters)).toEqual({ entity: "invoice" });
    });

    it("the other workspace's records can't be found by name or number", async () => {
      expect((await run("sales_lookup", { entity: "invoice", name: "INV-B" })).total).toBe(0);
    });

    it("a linked name from another workspace doesn't resolve, and the error reveals only what was typed", async () => {
      const r = await run("sales_lookup", { entity: "invoice", linkedTo: { field: "customerId", name: "Bravo Secret" } });
      expect(r.error).toBe('No customer matching "Bravo Secret" was found.');
    });

    it("a linked id from another workspace returns only this workspace's records", async () => {
      const r = await run("sales_lookup", { entity: "invoice", linkedTo: { field: "customerId", id: String(foreign) } });
      expect(r.rows.map((x: any) => x.number)).toEqual(["INV-5"]);
      expect(r.rows[0].customerName).toBeUndefined();
    });

    it("erp_query rejects a tenantId outright", async () => {
      await expect(run("erp_query", { entity: "invoice", operation: "count", tenantId: BRAVO })).rejects.toThrow(/invalid or unsupported/);
    });
  });

  describe("B20: manufacturing orders", () => {
    const statuses = ["demand_forecast", "production_order", "in_production", "in_production", "qc_pending", "finished", "cancelled"];

    beforeAll(async () => {
      for (const [i, productionStatus] of statuses.entries()) await raw(ManufacturingOrder, { tenantId: ALPHA, productionStatus, status: "approved", header: { name: `MO-${i + 1}`, quantity: i + 1 } });
      await raw(ManufacturingOrder, { tenantId: BRAVO, productionStatus: "in_production", status: "approved", header: { name: "MO-FOREIGN", quantity: 9 } });
    });

    it("the general list holds every order", async () => {
      const r = await read("manufacturing_lookup", { entity: "production_order" });
      expect(r.total).toBe(7);
      expect(r.rows.map((x: any) => x.name).sort()).toEqual(["MO-1", "MO-2", "MO-3", "MO-4", "MO-5", "MO-6", "MO-7"]);
    });

    it("the active list holds only orders on the shop floor", async () => {
      const r = await read("manufacturing_lookup", { entity: "shop_floor_order" });
      expect(r.total).toBeLessThan(7);
      expect(r.rows.map((x: any) => x.name)).toEqual(expect.arrayContaining(["MO-3", "MO-4"]));
      expect(JSON.stringify(r)).not.toMatch(/MO-6|MO-7|FOREIGN/);
    });

    it("nothing named work order points at the active-only view", () => {
      const entities: string[] = (READ_TOOLS.manufacturing_lookup.spec.parameters as any).properties.entity.enum;
      expect(entities).toContain("production_order");
      expect(entities).not.toContain("work_order");
      expect(READ_TOOLS.manufacturing_lookup.spec.description).toMatch(/production_order is EVERY manufacturing order or work order/);
    });
  });

  describe("records added to the lookups", () => {
    const employee = oid(), expenseAccount = oid(), nimbus = oid(), foreignAccount = oid();
    const bill = (name: string, partnerId: unknown, state: string, paymentState: string, amountTotal: number, amountResidual: number, dueDate: Date, over: object = {}) =>
      raw(Invoice, { tenantId: ALPHA, name, moveType: "in_invoice", partnerId, state, paymentState, amountTotal, amountResidual, dueDate, invoiceDate: past, ...over });

    beforeAll(async () => {
      await raw(Customer, { tenantId: ALPHA, header: { name: "Acme Traders" } });
      await raw(Customer, { tenantId: ALPHA, header: { name: "Orbit North" } });
      await raw(Customer, { tenantId: ALPHA, header: { name: "Orbit South" } });
      await bill("BILL-1", acme, "posted", "not_paid", 400, 250, past); // overdue
      await bill("BILL-2", zenith, "posted", "partial", 300, 100, future);
      await bill("BILL-3", acme, "draft", "not_paid", 8888, 8888, past); // a draft isn't a liability
      await bill("BILL-4", zenith, "posted", "paid", 500, 0, past);
      await bill("OUT-1", acme, "posted", "not_paid", 40, 40, past, { moveType: "out_invoice" }); // a customer invoice, not a bill
      await bill("BILL-F", foreign, "posted", "not_paid", 999999, 999999, past, { tenantId: BRAVO });

      await raw(User, { _id: employee, tenantId: ALPHA, name: "Meera Shah", email: "m@alpha.test" });
      await raw(Account, { _id: expenseAccount, tenantId: ALPHA, name: "Travel", code: "6100" });
      const expense = (description: string, total: number, status: string, expenseDate: string, tenantId = ALPHA) =>
        raw(Expense, { tenantId, description, category: "Travel", total, taxAmount: 0, paidBy: "employee", employeeId: employee, accountId: expenseAccount, expenseDate: new Date(expenseDate), status, notes: "PRIVATE-NOTE" });
      await expense("Flight", 700, "approved", "2026-03-31T18:30:00.000Z"); // 1 April in IST
      await expense("Hotel", 300, "draft", "2026-03-31T18:29:00.000Z"); // still 31 March in IST
      await expense("Foreign", 999999, "approved", "2026-04-02T00:00:00.000Z", BRAVO);
      await raw(Asset, { tenantId: ALPHA, name: "Lathe", purchaseDate: past, originalValue: 5000, salvageValue: 100, method: "linear", durationYears: 5, status: "posted" });
      await raw(Asset, { tenantId: BRAVO, name: "Foreign Lathe", purchaseDate: past, originalValue: 999999, salvageValue: 0, method: "linear", durationYears: 5, status: "posted" });

      await raw(CrmAccount, { _id: nimbus, tenantId: ALPHA, company_name: "Nimbus Works" });
      await raw(CrmAccount, { _id: foreignAccount, tenantId: BRAVO, company_name: "Bravo Works" });
      await raw(CrmContact, { tenantId: ALPHA, first_name: "Asha", last_name: "Rao", email: "asha@nimbus.test", designation: "CFO", account_id: nimbus, is_decision_maker: true, is_primary: true });
      await raw(CrmContact, { tenantId: BRAVO, first_name: "Asha", last_name: "Foreign", email: "asha@bravo.test", account_id: foreignAccount });

      const batch = (batchNumber: string, expiryDate: string, tenantId = ALPHA) => raw(Batch, { tenantId, batchNumber, lotNumber: `L-${batchNumber}`, itemCode: "I1", itemName: "Resin", quantity: 5, manufactureDate: past, expiryDate: new Date(expiryDate), warehouse: "Main", status: "active" });
      await batch("BT-1", "2026-12-15T00:00:00.000Z");
      await batch("BT-2", "2027-06-01T00:00:00.000Z");
      await batch("BT-F", "2026-12-15T00:00:00.000Z", BRAVO);
      const order = (orderNumber: string, totalAmount: number, status: string, tenantId = ALPHA) => raw(InventoryOrder, { tenantId, orderNumber, customerName: "Rao Stores", orderDate: past, expectedDeliveryDate: future, items: [{ itemCode: "I1", itemName: "Resin", quantity: 2 }], totalAmount, status, warehouse: "Main", customerEmail: "PRIVATE@x.test" });
      await order("IO-1", 1200, "approved");
      await order("IO-2", 800, "draft");
      await order("IO-F", 999999, "approved", BRAVO);
      const item = (name: string, quantity: number, reorderLevel: number, tenantId = ALPHA) => raw(InventoryItem, { tenantId, name, itemCode: name, category: "Raw", quantity, unit: "kg", reorderLevel, warehouse: "Main", status: "in-stock" });
      await item("Low", 2, 5);
      await item("AtLevel", 5, 5);
      await item("Plenty", 50, 5);
      await item("ForeignLow", 1, 5, BRAVO);
    }, 60_000);

    it("open vendor bills total the outstanding balance and equal finance_position payables", async () => {
      const open = await read("bill_expense_asset_lookup", { entity: "vendor_bill", operation: "sum", status: "open" });
      expect([open.total, open.sum]).toEqual([2, 350]);
      const position = (await read("finance_position", {})).rows[0];
      expect(position).toMatchObject({ payables: 350, payableBills: 2 });
    });

    it("overdue bills go by due date, and customer invoices are never bills", async () => {
      const overdue = await read("bill_expense_asset_lookup", { entity: "vendor_bill", status: "overdue" });
      expect(overdue.rows.map((b: any) => b.number)).toEqual(["BILL-1"]);
      const all = await read("bill_expense_asset_lookup", { entity: "vendor_bill", operation: "count" });
      expect(all.total).toBe(4);
    });

    it("ranks who we owe from balances, and names suppliers inside the workspace only", async () => {
      const r = await read("bill_expense_asset_lookup", { entity: "vendor_bill", operation: "group", groupBy: "supplierId", status: "open" });
      expect(r.rows.map((g: any) => [g.group, g.amount])).toEqual([["Acme", 250], ["Zenith", 100]]);
      expect(JSON.stringify(r)).not.toContain("Secret");
    });

    it("an exact supplier name means that supplier, a partial one says what it combined", async () => {
      const exact = await read("bill_expense_asset_lookup", { entity: "vendor_bill", operation: "sum", status: "open", linkedTo: { field: "supplierId", name: "acme" } });
      expect([exact.sum, exact.note]).toEqual([250, undefined]);
      const partial = await read("bill_expense_asset_lookup", { entity: "vendor_bill", operation: "sum", status: "open", linkedTo: { field: "supplierId", name: "Orbit" } });
      expect(partial.total).toBe(0);
      expect(partial.note).toMatch(/matched 2 different records \(Orbit North, Orbit South\)/);
    });

    it("a linked name or id from another workspace finds nothing", async () => {
      expect((await read("bill_expense_asset_lookup", { entity: "vendor_bill", linkedTo: { field: "supplierId", name: "Bravo Secret" } })).error).toMatch(/No supplier/);
      expect((await read("bill_expense_asset_lookup", { entity: "vendor_bill", linkedTo: { field: "supplierId", id: String(foreign) } })).total).toBe(0);
    });

    it("expenses use India days, and leave out notes", async () => {
      const april = await read("bill_expense_asset_lookup", { entity: "expense", operation: "sum", dateFrom: "2026-04-01", dateTo: "2026-04-30" });
      expect([april.total, april.sum]).toEqual([1, 700]);
      const list = await read("bill_expense_asset_lookup", { entity: "expense", linkedTo: { field: "employeeId", name: "Meera Shah" } });
      expect(list.total).toBe(2);
      expect(JSON.stringify(list)).not.toContain("PRIVATE-NOTE");
    });

    it("assets show purchase value in this workspace only", async () => {
      expect(await read("bill_expense_asset_lookup", { entity: "asset", operation: "sum" })).toMatchObject({ total: 1, sum: 5000 });
    });

    it("contacts are found by full name and by account, in this workspace only", async () => {
      const byName = await read("crm_lookup", { entity: "contact", name: "Asha Rao" });
      expect(byName.rows.map((c: any) => [c.email, c.designation, c.decisionMaker])).toEqual([["asha@nimbus.test", "CFO", true]]);
      expect((await read("crm_lookup", { entity: "contact", linkedTo: { field: "accountId", name: "Nimbus Works" } })).total).toBe(1);
      expect((await read("crm_lookup", { entity: "contact", operation: "count" })).total).toBe(1);
    });

    it("batches filter by expiry, in this workspace only", async () => {
      const r = await read("inventory_lookup", { entity: "batch", dateFrom: "2026-12-01", dateTo: "2026-12-31" });
      expect(r.rows.map((b: any) => b.number)).toEqual(["BT-1"]);
    });

    it("inventory orders total by status and leave out customer email", async () => {
      expect(await read("inventory_lookup", { entity: "inventory_order", operation: "sum", status: "approved" })).toMatchObject({ total: 1, sum: 1200 });
      expect(JSON.stringify(await read("inventory_lookup", { entity: "inventory_order" }))).not.toContain("PRIVATE");
    });

    it("reorder compares each item with its own level, at or below it", async () => {
      const r = await read("inventory_lookup", { entity: "item", status: "reorder" });
      expect(r.rows.map((i: any) => i.name).sort()).toEqual(["AtLevel", "Low"]);
    });

    it("roles outside the module are refused the new reads", async () => {
      await expect(read("bill_expense_asset_lookup", { entity: "expense" }, ALPHA, "hr")).rejects.toThrow(/role/i);
      await expect(read("bill_expense_asset_lookup", { entity: "vendor_bill" }, ALPHA, "sales")).rejects.toThrow(/role/i);
      await expect(read("inventory_lookup", { entity: "batch" }, ALPHA, "hr")).rejects.toThrow(/role/i);
      await expect(read("crm_lookup", { entity: "contact" }, ALPHA, "finance")).rejects.toThrow(/role/i);
    });

    it("a bad date is an error, not all-time figures", async () => {
      expect((await read("bill_expense_asset_lookup", { entity: "expense", operation: "sum", dateFrom: "April 2026" })).error).toMatch(/YYYY-MM-DD/);
    });

    it("financial_summary has real figures for a posted period and no data for an empty one", async () => {
      const withEntries = (await read("financial_summary", {})).rows[0];
      expect(withEntries.postedEntries).toBe(1);
      expect(withEntries.debitTotal).toBe(0); // one posted entry whose lines carry no account: a real zero, not missing data
      const empty = (await read("financial_summary", { dateFrom: "2020-01-01", dateTo: "2020-01-31" })).rows[0];
      expect(empty).toMatchObject({ postedEntries: 0, debitTotal: null, incomeTotal: null, expenseTotal: null, balanced: null });
    });
  });

  it("existing operations return what they did", async () => {
    expect(await read("crm_lookup", { entity: "opportunity", operation: "sum", status: "open" })).toMatchObject({ total: 2, sum: 150, rows: [] });
    expect(await read("crm_lookup", { entity: "opportunity", operation: "count" })).toMatchObject({ total: 3, rows: [] });
    expect((await read("purchase_lookup", { entity: "purchase_order", status: "open", operation: "count" })).total).toBe(2);
  });
});
