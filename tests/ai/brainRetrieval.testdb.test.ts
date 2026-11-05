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

  it("existing operations return what they did", async () => {
    expect(await read("crm_lookup", { entity: "opportunity", operation: "sum", status: "open" })).toMatchObject({ total: 2, sum: 150, rows: [] });
    expect(await read("crm_lookup", { entity: "opportunity", operation: "count" })).toMatchObject({ total: 3, rows: [] });
    expect((await read("purchase_lookup", { entity: "purchase_order", status: "open", operation: "count" })).total).toBe(2);
  });
});
