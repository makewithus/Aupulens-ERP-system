/**
 * PLT-11 (Cross-module 03 p. 15): semantic index pipeline (outbox handler → AiEmbedding with module +
 * provenance), module-filtered retrieval, the six Aupulens module tools, and the figure check.
 * Deterministic fake embed adapter only: no vendor HTTP call is made.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import AiEmbedding from "@/models/ai/AiEmbedding";
import AgentRun from "@/models/ai/AgentRun";
import SaleOrder from "@/models/sales/SaleOrder";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Invoice from "@/models/finance/Invoice";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Customer from "@/models/sales/Customer";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import Product from "@/models/inventory/Product";
import Employee from "@/models/hr/Employee";
import Project from "@/models/shared/Project";
import AdminTask from "@/models/admin/Task";
import CrmAuditLog from "@/models/crm/CrmAuditLog";
import { registerLlmProvider, type LlmProvider } from "@/lib/llm";
import { clearResidencyCache } from "@/lib/llm/routes";
import { upsertEmbedding } from "@/lib/ai/rag";
import { docTypeForEvent, semanticIndexHandler } from "@/lib/ai/semanticIndex";
import { runReadTool } from "@/lib/ai/brain/catalogue";
import { lookupReplyGrounded } from "@/lib/ai/brain/grounding";
import { SALES_INVOICE_STATUS } from "@/lib/constants/statuses";

const runDb = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-plt11";
const USER = new mongoose.Types.ObjectId();
const scope = (role: string) => ({ tenantId: T, userId: String(USER), role });
const MODELS: mongoose.Model<any>[] = [AiEmbedding, SaleOrder, PurchaseOrder, Invoice, SalesInvoice as any, Customer, Party, PartyRole, Product, Employee, Project, AdminTask];

const embedCalls: string[] = [];
const fake: LlmProvider = {
  id: "azure-openai",
  capabilities: { strictTools: true, files: false, images: false, promptCache: false, batch: false },
  async run() {
    throw new Error("PLT-11 tests never call run()");
  },
  async embed(texts, target) {
    embedCalls.push(...texts);
    return { vectors: texts.map((t) => [/steel/i.test(t) ? 1 : 0.1, /pump/i.test(t) ? 1 : 0.1]), dim: 2, model: target.model };
  },
};

// CrmAuditLog and AgentRun are append-only through their models, so the disposable DB is cleaned through raw collections.
const clean = () => Promise.all([...MODELS.map((m) => m.deleteMany({ tenantId: T })), AgentRun.collection.deleteMany({ tenantId: T }), CrmAuditLog.collection.deleteMany({ tenantId: T }), Organization.deleteMany({ subdomain: T })]);
const event = (eventKey: string, payload: Record<string, unknown>) => ({ id: "e", tenantId: T, eventKey, idempotencyKey: "k", payload, createdAt: new Date() });
async function deliver(eventKey: string, payload: Record<string, unknown>) {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(() => semanticIndexHandler.handle(event(eventKey, payload), session));
  } finally {
    await session.endSession();
  }
}

describe.skipIf(!runDb)("PLT-11 semantic index + Aupulens module tools (DB)", () => {
  const env = { ...process.env };
  const customerId = new mongoose.Types.ObjectId();

  beforeAll(async () => {
    await connectDB();
    await AiEmbedding.init();
    process.env.AZURE_OPENAI_EMBEDDING_DEPLOYMENT = "embed-v1";
    process.env.AZURE_OPENAI_REGION = "centralindia";
    clearResidencyCache();
    registerLlmProvider(fake);
    await clean();
    await Organization.create({
      subdomain: T, name: "PLT-11 Org", ownerUserId: USER, tier: "enterprise", isActive: true, subscriptionStatus: "active",
      settings: { enabledModules: ["crm", "sales", "finance", "inventory", "hr", "project", "projects", "manufacturing", "admin"] },
    });
    await Customer.collection.insertOne({ _id: customerId, tenantId: T, header: { name: "Acme Steel" } });
  }, 60_000);

  afterAll(async () => {
    await clean();
    process.env = env;
  });

  it("re-embeds a document on its event inside the relay session, with module and provenance; drops it once deleted; never indexes payroll", async () => {
    const soId = new mongoose.Types.ObjectId();
    await SaleOrder.collection.insertOne({ _id: soId, tenantId: T, header: { name: "SO-0001", partnerId: customerId, dateOrder: new Date("2026-12-01T10:00:00Z") }, status: "approved", totals: { amountTotal: 5000 } });
    await deliver("sales.order.status_changed", { documentId: String(soId) });

    const row = await AiEmbedding.findOne({ tenantId: T, sourceType: "sales.order", sourceId: String(soId) }).lean();
    expect(row).toMatchObject({ module: "sales", chunk: 0, provider: "azure-openai", model: "embed-v1", dim: 2 });
    expect(row!.text).toContain("SO-0001");
    expect(row!.text).toContain("total 5000");
    expect(row!.text).toContain("dated 2026-12-01");

    // A second event re-embeds the same row (one vector per subject).
    await SaleOrder.collection.updateOne({ _id: soId }, { $set: { status: "posted" } });
    await deliver("doc.transitioned", { docType: "sales.order", documentId: String(soId) });
    expect(await AiEmbedding.countDocuments({ tenantId: T, sourceId: String(soId) })).toBe(1);
    expect((await AiEmbedding.findOne({ tenantId: T, sourceId: String(soId) }).lean())!.text).toContain("status posted");

    await SaleOrder.collection.deleteOne({ _id: soId });
    await deliver("sales.order.status_changed", { documentId: String(soId) });
    expect(await AiEmbedding.countDocuments({ tenantId: T, sourceId: String(soId) })).toBe(0);

    expect(docTypeForEvent("doc.created", { docType: "hr.payroll_run" })).toBeUndefined();
    expect(semanticIndexHandler.eventKeys.some((k) => k.startsWith("hr."))).toBe(false);
  });

  it("search_index only returns rows of modules the user may enter", async () => {
    await upsertEmbedding(T, "sales.order", "a1", "Sales order for steel rods", "sales");
    await upsertEmbedding(T, "purchase.order", "a2", "Purchase order for steel sheets", "finance");
    await AiEmbedding.collection.insertOne({ tenantId: T, sourceType: "invoice", sourceId: "legacy", text: "Old steel invoice", embedding: [1, 0.1], chunk: 0 });

    const ids = async (role: string) => ((await runReadTool("search_index", { query: "steel" }, scope(role))) as any).rows.map((r: any) => r.id).sort();
    expect(await ids("sales")).toEqual(["a1"]);
    expect(await ids("finance")).toEqual(["a2"]);
    expect(await ids("admin")).toEqual(["a1", "a2"]); // rows indexed before PLT-11 (no module) stay hidden until re-indexed
    expect(embedCalls).toContain("steel");
  });

  it("party 360 and open orders show only the sections the role may see", async () => {
    const partyId = new mongoose.Types.ObjectId();
    await Party.collection.insertOne({
      _id: partyId, tenantId: T, kind: "company", legalName: "Acme Steel Pvt Ltd", displayName: "Acme Steel", nameNorm: "acme steel",
      gstins: [{ gstin: "27AAAAA0000A1Z5", stateCode: "27", status: "active" }],
      legacyRefs: { customerIds: [String(customerId)], vendorIds: [], crmAccountIds: [], employeeIds: [] },
    });
    await PartyRole.collection.insertOne({ tenantId: T, partyId, role: "customer", status: "active" });
    await SalesInvoice.collection.insertOne({ tenantId: T, customerId, status: SALES_INVOICE_STATUS.SAVED, totalAmount: 1000, payments: [{ amount: 400 }] });
    await Invoice.collection.insertOne({ tenantId: T, partnerId: customerId, moveType: "in_invoice", state: "posted", amountResidual: 250 });
    await SaleOrder.collection.insertOne({ tenantId: T, header: { name: "SO-0002", partnerId: customerId, dateOrder: new Date() }, status: "approved", totals: { amountTotal: 5000 } });
    await SaleOrder.collection.insertOne({ tenantId: T, header: { name: "SO-DRAFT", partnerId: customerId, dateOrder: new Date() }, status: "draft", totals: { amountTotal: 99 } });
    await PurchaseOrder.collection.insertOne({ tenantId: T, name: "PO/2026/0001", partnerId: customerId, dateOrder: new Date(), status: "approved", totals: { amountTotal: 700 } });

    const p360 = async (role: string, args: Record<string, unknown> = { party: "27aaaaa0000a1z5" }) => ((await runReadTool("get_party_360", args, scope(role))) as any).rows[0];
    const sales = await p360("sales");
    expect(sales).toMatchObject({ name: "Acme Steel", roles: "customer (active)", openInvoices: 1, receivable: 600, openSalesOrders: 1, openSalesOrderValue: 5000 });
    expect(sales).not.toHaveProperty("payable");
    const finance = await p360("finance", { party: "Acme" });
    expect(finance).toMatchObject({ openBills: 1, payable: 250, openPurchaseOrders: 1, openPurchaseOrderValue: 700 });
    expect(finance).not.toHaveProperty("receivable");
    expect(await p360("admin")).toMatchObject({ receivable: 600, payable: 250 });

    const salesOrders: any = await runReadTool("get_open_orders", {}, scope("sales"));
    expect(salesOrders).toMatchObject({ total: 1, sum: 5000 });
    expect(salesOrders.rows[0]).toMatchObject({ kind: "sales", number: "SO-0002", party: "Acme Steel" });
    expect(await runReadTool("get_open_orders", { kind: "sales" }, scope("finance"))).toMatchObject({ error: expect.any(String) });
    const both: any = await runReadTool("get_open_orders", { party: "acme" }, scope("admin"));
    expect(both.total).toBe(2);
    expect(both.sum).toBeUndefined();
  });

  it("get_stock, get_employee (salary masked) and get_project_status keep their module gates", async () => {
    await Product.collection.insertOne({ tenantId: T, header: { name: "Pump P1" }, tab_general_information: { default_code: "P1" } });
    expect(await runReadTool("get_stock", { product: "Pump" }, scope("inventory"))).toMatchObject({ entity: "stock", rows: [{ name: "Pump P1", onHand: 0 }] });
    await expect(runReadTool("get_stock", { product: "Pump" }, scope("sales"))).rejects.toMatchObject({ code: "PERMISSION_DENIED" });

    await Employee.collection.insertOne({ tenantId: T, employeeCode: "E-77", firstName: "Meera", lastName: "Shah", email: "m@x.test", phone: "1", dateOfJoining: new Date(), salary: { grossSalary: 91234 } });
    const emp: any = await runReadTool("get_employee", { query: "Meera" }, scope("hr"));
    expect(emp.rows[0]).toMatchObject({ code: "E-77", salary: "masked" });
    expect(JSON.stringify(emp)).not.toContain("91234");
    await expect(runReadTool("get_employee", { query: "Meera" }, scope("sales"))).rejects.toMatchObject({ code: "PERMISSION_DENIED" });

    const past = new Date(Date.now() - 86_400_000 * 3);
    const pid = new mongoose.Types.ObjectId();
    await Project.collection.insertOne({ _id: pid, tenantId: T, name: "Plant Upgrade", status: "active", priority: "High", progress: 40, dueDate: past });
    await AdminTask.collection.insertMany([
      { tenantId: T, project: pid, status: "done" },
      { tenantId: T, project: pid, status: "todo", dueDate: past },
      { tenantId: T, project: pid, status: "in_progress" },
    ]);
    const proj: any = await runReadTool("get_project_status", { project: "plant" }, scope("project"));
    expect(proj.rows[0]).toMatchObject({ name: "Plant Upgrade", progress: 40, overdue: true, openTasks: 2, doneTasks: 1, overdueTasks: 1 });
    await expect(runReadTool("get_project_status", { project: "plant" }, scope("hr"))).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });
});

describe("PLT-11 figure check", () => {
  const stock = (tool: string) => [{ tool, result: { entity: "stock", total: 1, rows: [{ id: "x", name: "Pump", onHand: 35 }], truncated: false } }];
  it("a module-tool reply must take every number of 10 or more from the results", () => {
    expect(lookupReplyGrounded("You have 35 units of Pump.", stock("get_stock"), ["how many pumps?"])).toBe(true);
    expect(lookupReplyGrounded("You have 47 units of Pump.", stock("get_stock"), ["how many pumps?"])).toBe(false);
    expect(lookupReplyGrounded("You have 35 units, enough for 2 orders.", stock("get_stock"), ["how many pumps?"])).toBe(true);
  });
  it("older lookup tools keep the money-only check", () => {
    expect(lookupReplyGrounded("You have 47 units of Pump.", stock("stock_level"), ["how many pumps?"])).toBe(true);
  });
  it("money still may be a stated total", () => {
    const work = [{ tool: "get_open_orders", result: { entity: "open_orders", total: 1, sum: 5000, rows: [{ id: "o", amountTotal: 5000 }], truncated: false } }];
    expect(lookupReplyGrounded("One open order worth ₹5,000.", work, ["open orders?"])).toBe(true);
    expect(lookupReplyGrounded("One open order worth ₹7,000.", work, ["open orders?"])).toBe(false);
  });
});
