import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, afterAll, beforeEach, afterEach, describe, it, expect, vi } from "vitest";

const h = vi.hoisted(() => ({ callModel: vi.fn(), auth: vi.fn() }));
vi.mock("@/lib/db", () => ({ default: async () => {} }));
vi.mock("@/auth", () => ({ auth: h.auth }));
// Only the model is faked; tenant gating is exercised by its own tests. Everything else (actions, DB, auth) is real.
vi.mock("@/lib/ai/tenantAi", () => ({
  resolveTenantAiSettings: async () => ({ tier: "enterprise", aiSettings: {}, subscriptionBlocked: false }),
  callClaudeForTenant: h.callModel,
}));
vi.mock("@/lib/platform/entitlements/resolve", async (orig) => ({
  ...(await orig<any>()),
  resolveEntitlements: async (tenantId: string) => ({ source: "plan", planKey: "enterprise", modules: ["sales", "crm", "finance", "admin", "inventory", "hr", "project", "manufacturing"], limits: {}, featureFlags: { ai_brain: !tenantId.startsWith("noflag") } }),
}));

import Customer from "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import CrmTask from "@/models/crm/Task";
import CrmLead from "@/models/crm/Lead";
import CrmAuditLog from "@/models/crm/CrmAuditLog";
import AiCommandProposal from "@/models/ai/AiCommandProposal";
import ChatHistory from "@/models/ai/ChatHistory";
import Organization from "@/models/admin/Organization";
import User from "@/models/auth/User";
import { tryErpAssistant } from "@/lib/ai/erpAssistant";
import { confirmPlan } from "@/lib/ai/brain/executor";
import { runReadTool } from "@/lib/ai/brain/catalogue";
import CrmAccount from "@/models/crm/Account";
import CrmOpportunity from "@/models/crm/Opportunity";
import CrmCase from "@/models/crm/Case";
import Payment from "@/models/sales/Payment";
import SalesQuotation from "@/models/sales/SalesQuotation";
import SaleOrder from "@/models/sales/SaleOrder";
import CrmContact from "@/models/crm/Contact";
import Warehouse from "@/models/inventory/Warehouse";
import Product from "@/models/inventory/Product";
import StockTransfer from "@/models/inventory/StockTransfer";
import Stock from "@/models/inventory/Stock";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import Employee from "@/models/hr/Employee";
import Department from "@/models/hr/Department";
import Attendance from "@/models/hr/Attendance";
import LeaveRequest from "@/models/hr/LeaveRequest";
import Project from "@/models/shared/Project";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import AdminTask from "@/models/admin/Task";
import BillOfMaterial from "@/models/manufacturing/BillOfMaterial";
import ItemBOM from "@/models/manufacturing/ItemBOM";
import Item from "@/models/manufacturing/Item";
import { getOnHandQuantity } from "@/lib/inventory/stockGuard";

const mongoPort = process.env.QA_DISPOSABLE_MONGO_PORT || "27183";
const mongoUri = `mongodb://127.0.0.1:${mongoPort}/aupulens_test_brain_${randomUUID().replaceAll("-", "")}`;
const tenantId = `brain-${randomUUID()}`;
const noFlagTenant = `noflag-${randomUUID()}`;
const otherTenant = `brain-other-${randomUUID()}`;
const salesUserId = new mongoose.Types.ObjectId().toString();

const ask = (text: string, conversationId: string, opts: { role?: string; tenant?: string; userId?: string; module?: "sales" | "finance" | "admin" | "inventory" | "crm" | "hr" | "projects" | "manufacturing"; brainOnly?: boolean } = {}) =>
  tryErpAssistant({ tenantId: opts.tenant ?? tenantId, userId: opts.userId ?? salesUserId, role: opts.role ?? "sales", module: (opts.module as any) ?? "sales", conversationId, text, requestId: randomUUID(), brainOnly: opts.brainOnly ?? (opts.module === "crm" || opts.module === "inventory" || opts.module === "hr" || opts.module === "projects" || opts.module === "manufacturing") });
const modelCalls = (...calls: { name: string; args: Record<string, unknown> }[]) => ({ gated: false, text: "", toolCalls: calls });
const modelText = (text: string) => ({ gated: false, text });

beforeAll(async () => {
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 5000 });
  await Promise.all([Customer.init(), SalesInvoice.init(), CrmTask.init(), CrmLead.init(), CrmAuditLog.init(), AiCommandProposal.init(), ChatHistory.init(), Organization.init(), User.init(), Account.init(), JournalEntry.init(), Employee.init(), Department.init(), Attendance.init(), LeaveRequest.init(), Project.init(), ManufacturingOrder.init(), BillOfMaterial.init(), ItemBOM.init()]);
  for (const t of [tenantId, noFlagTenant, otherTenant]) await Organization.create({ name: `Org ${t}`, subdomain: t, ownerUserId: salesUserId, tier: "enterprise", subscriptionStatus: "active" });
  await User.create({ _id: salesUserId, tenantId, name: "Brain Sales", email: "sales@brain.test", phone: "9876500001", role: "sales", userRole: "sales-executive", password: "hashed_dummy_password" });
});
// After its queued answers the model replies with plain text, which ends planning (as the real model does).
beforeEach(() => { process.env.AI_BRAIN_ENABLED = "true"; h.callModel.mockReset().mockResolvedValue(modelText("Here is the plan.")); });
afterEach(() => { delete process.env.AI_BRAIN_ENABLED; vi.restoreAllMocks(); });
afterAll(async () => {
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

const threeSteps = (name: string, qty = 2) => modelCalls(
  { name: "create_customer", args: { name, is_company: true } },
  { name: "create_invoice", args: { customerId: "{{step:1}}", lineItems: [{ name: "Chair", qty, unitPrice: 5000, taxRate: 18 }] } },
  { name: "create_task", args: { title: `Follow up ${name}`, dueInDays: 3 } },
);

describe("AI brain feature flag", () => {
  it("is completely inert when the environment switch is off", async () => {
    delete process.env.AI_BRAIN_ENABLED;
    expect(await ask("onboard Acme and bill them for two chairs", randomUUID())).toBeNull();
    expect(h.callModel).not.toHaveBeenCalled();
  });
  it("is inert for a tenant without the ai_brain feature flag", async () => {
    expect(await ask("onboard Acme and bill them for two chairs", randomUUID(), { tenant: noFlagTenant })).toBeNull();
    expect(h.callModel).not.toHaveBeenCalled();
  });
});

describe("AI brain plans", () => {
  it("plans three steps, runs them once on confirmation, verifies and audits each", async () => {
    const conv = randomUUID();
    h.callModel.mockResolvedValueOnce(threeSteps("Brain Acme"));
    const plan = await ask("Create customer Brain Acme, invoice 2 chairs at 5000, remind me to follow up", conv);
    expect(plan?.message).toMatch(/^Here's what I'll do:\n1\. Create a new company customer "Brain Acme"/);
    expect(plan?.actions?.map(a => a.value)).toEqual(["confirm plan", "cancel plan"]);
    expect(await Customer.countDocuments({ tenantId, "header.name": "Brain Acme" })).toBe(0); // nothing before confirmation

    const done = await ask("confirm", conv); // bare confirm resolves to the single pending plan
    expect(done?.message).toMatch(/^Done\. All 3 steps completed and verified/);
    const customer: any = await Customer.findOne({ tenantId, "header.name": "Brain Acme" }).lean();
    const invoice: any = await SalesInvoice.findOne({ tenantId, customerId: customer._id }).lean();
    expect(invoice.status).toBe("draft");
    expect(await CrmTask.countDocuments({ tenantId, title: "Follow up Brain Acme" })).toBe(1);
    expect(await CrmAuditLog.countDocuments({ tenantId, record_id: { $in: [customer._id, invoice._id] } })).toBe(2);
    const stored: any = await AiCommandProposal.findOne({ tenantId, actionType: "ai_plan", "params.conversationId": conv }).lean();
    expect(stored.status).toBe("executed");
    expect(stored.params.outcome).toBe("completed");
    expect(stored.params.steps.map((s: any) => s.status)).toEqual(["done", "done", "done"]);
  });

  it("stops at a failing step, keeps completed steps, skips the rest and says so", async () => {
    const conv = randomUUID();
    h.callModel.mockResolvedValueOnce(threeSteps("Brain Partial", 0)); // qty 0 is rejected by the invoice action
    await ask("set up Brain Partial", conv);
    const result = await ask("confirm plan", conv);
    expect(result?.message).toMatch(/^Partly done: 1 of 3 steps completed\. Step 2 failed/);
    expect(result?.message).toMatch(/✗ 2\..*NOT done: .*Quantity must be greater than zero/);
    expect(result?.message).toMatch(/– 3\. Create a CRM task "Follow up Brain Partial" due in 3 day\(s\), assigned to you — not run\./);
    expect(await Customer.countDocuments({ tenantId, "header.name": "Brain Partial" })).toBe(1);
    expect(await CrmTask.countDocuments({ tenantId, title: "Follow up Brain Partial" })).toBe(0);
  });

  it("runs a plan only once when confirmed twice at the same time", async () => {
    const conv = randomUUID();
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_customer", args: { name: "Brain Twice", is_company: false } }));
    await ask("onboard Brain Twice", conv);
    const results = await Promise.allSettled([ask("confirm plan", conv), ask("confirm plan", conv)]);
    expect(results.filter(r => r.status === "fulfilled" && /^Done/.test(r.value?.message || ""))).toHaveLength(1);
    expect(await Customer.countDocuments({ tenantId, "header.name": "Brain Twice" })).toBe(1);
    expect((await ask("confirm plan", conv))?.message).toMatch(/no plan waiting/);
  });

  it("asks instead of planning when the model needs clarification", async () => {
    const conv = randomUUID();
    h.callModel.mockResolvedValueOnce(modelText("Which customer should the invoice be for?"));
    expect((await ask("make an invoice", conv))?.message).toBe("Which customer should the invoice be for?");
    expect(await AiCommandProposal.countDocuments({ tenantId, actionType: "ai_plan", "params.conversationId": conv })).toBe(0);
  });

  it("can be cancelled, and an expired plan is never run", async () => {
    const conv = randomUUID();
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_customer", args: { name: "Brain Cancelled" } }));
    await ask("add Brain Cancelled", conv);
    expect((await ask("cancel plan", conv))?.message).toBe("Plan cancelled. Nothing was changed.");

    const conv2 = randomUUID();
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_customer", args: { name: "Brain Expired" } }));
    await ask("add Brain Expired", conv2);
    await AiCommandProposal.updateOne({ tenantId, "params.conversationId": conv2 }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await ask("confirm plan", conv2))?.message).toMatch(/expired and was not run|no plan waiting/); // the latter if TTL already removed it
    expect(await Customer.countDocuments({ tenantId, "header.name": { $in: ["Brain Cancelled", "Brain Expired"] } })).toBe(0);
  });
});

describe("AI brain security", () => {
  it("refuses a plan the user's role may not run, and re-checks the role at execution", async () => {
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_customer", args: { name: "Brain Finance" } }));
    await expect(ask("add Brain Finance", randomUUID(), { role: "finance", module: "finance" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });

    const conv = randomUUID();
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_customer", args: { name: "Brain Demoted" } }));
    await ask("add Brain Demoted", conv);
    // The role changed before confirming: the executor re-checks every step against the current session role.
    const result = await confirmPlan({ tenantId, userId: salesUserId, role: "hr" }, conv);
    expect(result?.message).toMatch(/^Nothing was changed/);
    expect(await Customer.countDocuments({ tenantId, "header.name": { $in: ["Brain Finance", "Brain Demoted"] } })).toBe(0);
  });

  it("rejects tools outside the catalogue and strips protected fields", async () => {
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "delete_lead", args: { leadName: "x" } }));
    expect((await ask("delete lead x", randomUUID()))?.message).toMatch(/isn't an action the assistant can perform\. Nothing was changed/);

    const conv = randomUUID();
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_customer", args: { name: "Brain Protected", tenantId: otherTenant, createdBy: "evil", _id: "x" } }));
    await ask("add Brain Protected", conv);
    await ask("confirm plan", conv);
    const created: any = await Customer.findOne({ "header.name": "Brain Protected" }).lean();
    expect(created.tenantId).toBe(tenantId);
    expect(String(created.createdBy)).toBe(salesUserId);
  });

  it("never targets another tenant's record by id, and another tenant cannot confirm the plan", async () => {
    const foreign = await Customer.create({ tenantId: otherTenant, createdBy: salesUserId, header: { name: "Foreign Co" }, contact_details: { email: "f@other.test" } });
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "update_customer", args: { customerId: String(foreign._id), changes: { email: "hacked@x.test" } } }));
    expect((await ask("change that customer's email", randomUUID()))?.message).toMatch(/couldn't find that customer in your workspace/);

    const conv = randomUUID();
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_customer", args: { name: "Brain Isolated" } }));
    await ask("add Brain Isolated", conv);
    const foreignConfirm: any = await ask("confirm plan", conv, { tenant: otherTenant }).catch((e) => e);
    expect(String(foreignConfirm?.message)).not.toMatch(/^Done/);
    expect(((await Customer.findById(foreign._id).lean()) as any).contact_details.email).toBe("f@other.test");
    expect(await Customer.countDocuments({ "header.name": "Brain Isolated" })).toBe(0);
  });
});

describe("AI brain read tools", () => {
  it("looks a customer up through the reviewed route as the current user, then answers", async () => {
    const c = await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "Route Ravi" }, contact_details: { email: "ravi@route.test" } });
    h.auth.mockResolvedValue({ user: { tenantId, id: salesUserId, role: "sales" } });
    h.callModel
      .mockResolvedValueOnce(modelCalls({ name: "get_customer", args: { customerId: String(c._id) } }))
      .mockResolvedValueOnce(modelText("Route Ravi's email is ravi@route.test."));
    expect((await ask("what is Route Ravi's email?", randomUUID()))?.message).toBe("Route Ravi's email is ravi@route.test.");
    expect(h.callModel.mock.calls[1][3]).toContain("ravi@route.test"); // lookup result fed back to the model

    // A role without Sales access gets an error result instead of the record.
    h.callModel
      .mockResolvedValueOnce(modelCalls({ name: "get_customer", args: { customerId: String(c._id) } }))
      .mockResolvedValueOnce(modelText("I can't access that."));
    h.auth.mockResolvedValue({ user: { tenantId, id: salesUserId, role: "finance" } });
    await ask("what is Route Ravi's email?", randomUUID(), { role: "finance", module: "finance" });
    expect(h.callModel.mock.calls[3][3]).not.toContain("ravi@route.test");
    expect(h.callModel.mock.calls[3][3]).toContain("error");
  });

  it("runs erp_query lookups and feeds results back to the model", async () => {
    h.callModel
      .mockResolvedValueOnce(modelCalls({ name: "erp_query", args: { entity: "customer", operation: "count" } }))
      .mockResolvedValueOnce(modelText("You have some customers."));
    await ask("give me an overview of my customer base", randomUUID());
    expect(h.callModel.mock.calls[1][3]).toMatch(/"tool":"erp_query".*"entity":"customer","total":\d+/);
  });

  it("returns structured rows with ids, scoped to the user's own workspace", async () => {
    const own = await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "Scoped Sunil" } });
    const foreign = await Customer.create({ tenantId: otherTenant, createdBy: salesUserId, header: { name: "Scoped Sunil" } });
    h.callModel
      .mockResolvedValueOnce(modelCalls({ name: "erp_query", args: { entity: "customer", operation: "search", name: "Scoped Sunil" } }))
      .mockResolvedValueOnce(modelText("Found one."));
    await ask("find Scoped Sunil", randomUUID());
    const fed = h.callModel.mock.calls[1][3] as string;
    expect(fed).toContain(`"id":"${own._id}"`);
    expect(fed).not.toContain(String(foreign._id));
  });
});

describe("AI brain module permissions", () => {
  it("offers each role only the tools of modules it may use", async () => {
    const { toolSpecsFor } = await import("@/lib/ai/brain/catalogue");
    const all = ["create_account", "create_contact", "create_customer", "create_invoice", "create_lead", "create_opportunity", "create_quote", "create_sales_order", "create_task", "crm_lookup", "erp_query", "get_customer", "sales_lookup", "search", "update_customer", "update_lead_status"];
    const financeTools = ["account_lookup", "create_journal_entry", "create_purchase_order", "financial_summary", "journal_lookup", "purchase_lookup", "supplier_lookup"];
    const hrTools = ["create_leave_request", "employee_lookup", "hr_lookup", "hr_summary"];
    const projectTools = ["create_project", "project_lookup", "project_summary", "update_project"];
    const manufacturingTools = ["bom_details", "create_production_order", "manufacturing_lookup", "manufacturing_summary", "production_order_details", "update_production_order"];
    const adminTools = ["admin_lookup", "create_admin_task", "update_admin_task"];
    for (const [role, expected] of [
      ["admin", [...all, "inventory_lookup", "stock_level", ...financeTools, "create_goods_receipt", "create_stock_adjustment", ...hrTools, ...projectTools, ...manufacturingTools, ...adminTools]],
      ["sales", all],
      ["crm", ["create_account", "create_contact", "create_lead", "create_opportunity", "create_task", "crm_lookup", "search", "update_lead_status"]],
      ["finance", [...financeTools, "search"]],
      ["inventory", ["create_goods_receipt", "create_stock_adjustment", "inventory_lookup", "search", "stock_level"]],
      ["hr", [...hrTools, "search"]],
      ["project", [...projectTools, "search"]],
      ["manufacturing", [...manufacturingTools, "search"]],
      ["production-manager", ["search"]], // a sub-role (User.userRole), never a session role
      ["unknown-role", ["search"]],
    ] as const) {
      const names = (await toolSpecsFor({ tenantId, userId: salesUserId, role })).map((t) => t.name).sort();
      expect(names, role).toEqual([...expected].sort());
    }
    // End to end: the model itself is only handed the permitted tools.
    h.callModel.mockResolvedValueOnce(modelText("ok"));
    await ask("xyzzy brain tool listing", randomUUID(), { role: "finance", module: "finance" });
    expect((h.callModel.mock.calls[0][4].tools as { name: string }[]).map((t) => t.name).sort()).toEqual([...financeTools, "search"].sort());
  });

  it("refuses a read from a module the role may not use, even if the model calls it anyway", async () => {
    const hidden = await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "Hidden Harish" } });
    h.callModel
      .mockResolvedValueOnce(modelCalls({ name: "erp_query", args: { entity: "customer", operation: "search", name: "Hidden Harish" } }))
      .mockResolvedValueOnce(modelText("I can't see that."));
    await ask("find Hidden Harish", randomUUID(), { role: "finance", module: "finance" });
    const fed = h.callModel.mock.calls[1][3] as string;
    expect(fed).toContain("does not permit");
    expect(fed).not.toContain(String(hidden._id));
  });

  it("registers only reviewed tools, each in its action's module, with no destructive actions", async () => {
    const { READ_TOOLS, WRITE_TOOLS, toolModule } = await import("@/lib/ai/brain/catalogue");
    const { COMMAND_ACTIONS } = await import("@/lib/ai/commandActions");
    for (const name of Object.keys(WRITE_TOOLS)) expect(toolModule(name)).toBe(COMMAND_ACTIONS[WRITE_TOOLS[name].action].module);
    for (const name of Object.keys(READ_TOOLS)) expect(toolModule(name)).toBeTruthy();
    for (const banned of ["delete_lead", "delete_ledger", "update_user_role"]) expect(WRITE_TOOLS[banned]).toBeUndefined();
    expect(WRITE_TOOLS.create_journal_entry).toBeDefined();
    expect(WRITE_TOOLS.create_leave_request).toBeDefined();
    expect(WRITE_TOOLS.create_production_order).toBeDefined();
  });
});

describe("AI brain Sales and CRM coverage", () => {
  const crmUserId = new mongoose.Types.ObjectId().toString();
  const salesScope = { tenantId, userId: salesUserId, role: "sales" };
  const crmChat = (text: string) => tryErpAssistant({ tenantId, userId: crmUserId, role: "crm", module: "crm", conversationId: randomUUID(), text, requestId: randomUUID(), brainOnly: true });

  it("leaves the CRM chat untouched while the brain is off", async () => {
    delete process.env.AI_BRAIN_ENABLED;
    expect(await crmChat("how many invoices do we have")).toBeNull();
    expect(h.callModel).not.toHaveBeenCalled();
  });

  it("lets a CRM user reach the brain from the CRM chat, with CRM tools only and no Sales answers", async () => {
    h.callModel.mockResolvedValueOnce(modelText("Here is what I found."));
    // A Sales question the deterministic Sales engine would answer goes to the brain instead, which only offers CRM tools.
    expect((await crmChat("how many invoices do we have"))?.message).toBe("Here is what I found.");
    expect((h.callModel.mock.calls[0][4].tools as { name: string }[]).map((t) => t.name).sort()).toEqual(["create_account", "create_contact", "create_lead", "create_opportunity", "create_task", "crm_lookup", "search", "update_lead_status"]);
  });

  it("reads CRM records with links, filters by a linked record and never crosses workspaces", async () => {
    const acct = await CrmAccount.create({ tenantId, company_name: "Linked Labs", createdBy: salesUserId });
    const foreign = await CrmAccount.create({ tenantId: otherTenant, company_name: "Linked Labs", createdBy: salesUserId });
    await CrmOpportunity.create({ tenantId, deal_name: "Labs Deal", account_id: acct._id, owner_id: salesUserId, createdBy: salesUserId, amount: 50000, stage: "Negotiation" });
    await CrmOpportunity.create({ tenantId: otherTenant, deal_name: "Labs Deal", account_id: foreign._id, owner_id: salesUserId, createdBy: salesUserId, amount: 99999 });

    const deals: any = await runReadTool("crm_lookup", { entity: "opportunity", linkedTo: { field: "accountId", id: String(acct._id) } }, salesScope);
    expect(deals.total).toBe(1);
    expect(deals.rows[0]).toMatchObject({ name: "Labs Deal", stage: "Negotiation", amount: 50000, accountId: String(acct._id) });
    expect(((await runReadTool("crm_lookup", { entity: "opportunity", operation: "sum", name: "Labs Deal" }, salesScope)) as any).sum).toBe(50000);
    expect(((await runReadTool("crm_lookup", { entity: "account", name: "Linked Labs" }, salesScope)) as any).rows.map((r: any) => r.id)).toEqual([String(acct._id)]);
    expect(((await runReadTool("crm_lookup", { entity: "opportunity", status: "Won" }, salesScope)) as any).error).toContain("Closed Won");
  });

  it("reads a customer's payments through the customer link; CRM-only roles can't read Sales records", async () => {
    const cust = await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "Paying Pooja" } });
    await Payment.create({ tenantId, customerId: cust._id, paymentNumber: "PAY-BRAIN-1", amountReceived: 1200 });
    const paid: any = await runReadTool("sales_lookup", { entity: "payment", linkedTo: { field: "customerId", id: String(cust._id) } }, salesScope);
    expect(paid.rows).toEqual([expect.objectContaining({ number: "PAY-BRAIN-1", amount: 1200, customerId: String(cust._id) })]);
    await expect(runReadTool("sales_lookup", { entity: "payment" }, { ...salesScope, role: "crm" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("applies the CRM screens' write permissions to CRM writes, at planning and again at execution", async () => {
    const original = process.env.ENFORCE_RBAC;
    delete process.env.ENFORCE_RBAC;
    try {
      h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_lead", args: { lead_name: "Perm Priya" } }));
      await expect(ask("xyzzy lead request one", randomUUID())).rejects.toMatchObject({ code: "PERMISSION_DENIED" });

      await User.updateOne({ _id: salesUserId }, { $set: { permissions: ["lead.create"] } });
      const conv = randomUUID();
      h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_lead", args: { lead_name: "Perm Priya" } }));
      await ask("xyzzy lead request two", conv);
      await User.updateOne({ _id: salesUserId }, { $set: { permissions: [] } }); // revoked before confirming
      expect((await confirmPlan(salesScope, conv)).message).toMatch(/^Nothing was changed/);
      expect(await CrmLead.countDocuments({ tenantId, lead_name: "Perm Priya" })).toBe(0);

      await User.updateOne({ _id: salesUserId }, { $set: { permissions: ["lead.create"] } });
      const conv2 = randomUUID();
      h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_lead", args: { lead_name: "Perm Priya" } }));
      await ask("xyzzy lead request three", conv2);
      await confirmPlan(salesScope, conv2);
      expect(await CrmLead.countDocuments({ tenantId, lead_name: "Perm Priya" })).toBe(1);
    } finally {
      await User.updateOne({ _id: salesUserId }, { $set: { permissions: [] } });
      if (original === undefined) delete process.env.ENFORCE_RBAC; else process.env.ENFORCE_RBAC = original;
    }
  });
});

describe("AI brain real-model pilot 1 regressions", () => {
  const salesScope = { tenantId, userId: salesUserId, role: "sales" };

  it("plans dependent writes proposed one per round as ONE plan, runs nothing until confirmed", async () => {
    const conv = randomUUID();
    // gpt-4o proposes one write, waits for its reference, then proposes the next.
    h.callModel
      .mockResolvedValueOnce(modelCalls({ name: "create_customer", args: { name: "Seq Sunrise", is_company: true } }))
      .mockResolvedValueOnce(modelCalls({ name: "create_invoice", args: { customerId: "{{step:1}}", lineItems: [{ name: "Chair", qty: 3, unitPrice: 2500, taxRate: 18 }] } }))
      .mockResolvedValueOnce(modelCalls({ name: "create_task", args: { title: "Follow up Seq Sunrise", dueInDays: 3 } }))
      .mockResolvedValueOnce(modelText("Planned three steps."));
    const planned = await ask("create customer Seq Sunrise, invoice them 3 chairs, follow up in 3 days", conv);
    expect(planned?.message).toMatch(/1\. [\s\S]*\n2\. [\s\S]*\n3\. /);
    expect(h.callModel.mock.calls[1][3]).toContain('"ref":"{{step:1}}"');
    expect(await Customer.countDocuments({ tenantId, "header.name": "Seq Sunrise" })).toBe(0);

    expect((await ask("confirm plan", conv))?.message).toMatch(/^Done/);
    const customer: any = await Customer.findOne({ tenantId, "header.name": "Seq Sunrise" }).lean();
    expect(await SalesInvoice.countDocuments({ tenantId, customerId: customer._id, status: "draft" })).toBe(1);
    expect(await CrmTask.countDocuments({ tenantId, title: "Follow up Seq Sunrise" })).toBe(1);
  });

  it("keeps earlier lookup results across rounds so chained lookups work (case -> account -> deals)", async () => {
    const acct = await CrmAccount.create({ tenantId, company_name: "Chain Corp", createdBy: salesUserId });
    await CrmCase.create({ tenantId, case_number: "CASE-CHAIN-1", title: "Chain printers down", account_id: acct._id, owner_id: salesUserId, createdBy: salesUserId, status: "Open" });
    await CrmOpportunity.create({ tenantId, deal_name: "Chain renewal", account_id: acct._id, owner_id: salesUserId, createdBy: salesUserId, amount: 7000 });
    h.callModel
      .mockResolvedValueOnce(modelCalls({ name: "crm_lookup", args: { entity: "case", name: "Chain printers" } }))
      .mockImplementationOnce(async (...a: any[]) => modelCalls({ name: "crm_lookup", args: { entity: "opportunity", linkedTo: { field: "accountId", id: /"accountId":"([a-f\d]{24})"/.exec(a[3])![1] } } }))
      .mockResolvedValueOnce(modelText("Chain Corp has the Chain renewal deal."));
    await ask("which account has the printer case and what deals does it have?", randomUUID());
    const last = h.callModel.mock.calls[2][3] as string;
    expect(last).toContain("CASE-CHAIN-1"); // round 1 still present
    expect(last).toContain("Chain renewal"); // round 2 result
  });

  it("filters by a related record's name inside the workspace, and explains instead of silently returning zero", async () => {
    for (const [tenant, amount] of [[tenantId, 500], [otherTenant, 900]] as const) {
      const a = await CrmAccount.create({ tenantId: tenant, company_name: "Named Nimbus", createdBy: salesUserId });
      await CrmOpportunity.create({ tenantId: tenant, deal_name: "Nimbus POS", account_id: a._id, owner_id: salesUserId, createdBy: salesUserId, amount });
    }
    const deals: any = await runReadTool("crm_lookup", { entity: "opportunity", operation: "sum", linkedTo: { field: "accountId", name: "Named Nimbus" } }, salesScope);
    expect(deals).toMatchObject({ total: 1, sum: 500 });

    const cust = await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "Named Pooja" } });
    await Payment.create({ tenantId, customerId: cust._id, paymentNumber: "PAY-NAMED-1", amountReceived: 300 });
    const paid: any = await runReadTool("sales_lookup", { entity: "payment", linkedTo: { field: "customerId", name: "Named Pooja" } }, salesScope);
    expect(paid.rows.map((r: any) => r.number)).toEqual(["PAY-NAMED-1"]);

    expect(((await runReadTool("crm_lookup", { entity: "opportunity", linkedTo: { field: "accountId", name: "Nobody Here" } }, salesScope)) as any).error).toMatch(/No account matching/);
    const byOwnName: any = await runReadTool("crm_lookup", { entity: "opportunity", name: "Named Nimbus" }, salesScope);
    expect(byOwnName.total).toBe(0);
    expect(byOwnName.note).toContain("linkedTo");
  });

  it("answers 'confirm plan' with nothing pending as a normal message", async () => {
    expect((await ask("confirm plan", randomUUID()))?.message).toBe("There's no plan waiting for confirmation in this conversation. Nothing was changed.");
  });

  it("instructs the model on lookups, task-only requests and hiding ids", async () => {
    await ask("xyzzy instruction check", randomUUID());
    const system = h.callModel.mock.calls[0][4].systemPrompt as string;
    expect(system).toContain('"search" is only a keyword fallback');
    expect(system).toContain("A task needs only a title");
    expect(system).toContain("Never show internal ids");
    expect(system).toContain("you MUST call its write tool");
  });
});

describe("AI brain browser-check regressions", () => {
  it("tells the model an empty keyword search is not proof a record doesn't exist (crm role sees no leads in search)", async () => {
    await CrmLead.create({ tenantId, lead_name: "Search Gap Lead", owner_id: salesUserId, createdBy: salesUserId, status: "Connected" });
    const r: any = await runReadTool("search", { term: "Search Gap Lead" }, { tenantId, userId: salesUserId, role: "crm" });
    expect(r.total).toBe(0);
    expect(r.note).toContain("crm_lookup");
    const viaLookup: any = await runReadTool("crm_lookup", { entity: "lead", name: "Search Gap Lead" }, { tenantId, userId: salesUserId, role: "crm" });
    expect(viaLookup.total).toBe(1);
  });
});

describe("AI brain duplicate customers and dependent-step summaries", () => {
  const plans = (conv: string) => AiCommandProposal.countDocuments({ tenantId, actionType: "ai_plan", "params.conversationId": conv });
  const proposeCustomer = async (args: Record<string, unknown>, conv = randomUUID()) => {
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_customer", args }));
    return { conv, reply: (await ask("xyzzy brain request", conv))?.message ?? "" };
  };

  it("asks instead of planning when email or phone matches an existing customer in the workspace, never changing it", async () => {
    const existing = await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "Dup Corp", displayName: "Dup Corp" }, contact_details: { email: "dup@corp.in", phone: "+91 98765-43210" } });
    const byEmail = await proposeCustomer({ name: "Dup Corporation", email: "DUP@corp.in" });
    expect(byEmail.reply).toMatch(/already exists[\s\S]*Dup Corp[\s\S]*same email[\s\S]*existing customer, or should I create a separate new customer\? Nothing was changed\./);
    expect(byEmail.reply).not.toContain(String(existing._id));
    expect(await plans(byEmail.conv)).toBe(0);
    expect((await proposeCustomer({ name: "Totally Different", phone: "9876543210" })).reply).toContain("same phone"); // formatting ignored
    expect(((await Customer.findById(existing._id).lean()) as any).header.name).toBe("Dup Corp");
  });

  it("does not see same-named customers in another workspace", async () => {
    await Customer.create({ tenantId: otherTenant, createdBy: salesUserId, header: { name: "Elsewhere Exports" } });
    const { conv, reply } = await proposeCustomer({ name: "Elsewhere Exports" });
    expect(reply).toMatch(/^Here's what I'll do/);
    expect(reply).not.toMatch(/already exists|Another customer/);
    expect(await plans(conv)).toBe(1);
  });

  it("allows a genuinely different customer with the same name but different identifiers, with a note; asks when nothing distinguishes them", async () => {
    await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "Ravi Twin" }, contact_details: { email: "ravi1@twin.in" } });
    const different = await proposeCustomer({ name: "Ravi Twin", email: "ravi2@twin.in" });
    expect(different.reply).toMatch(/Another customer with this name exists with different contact details/);
    expect((await ask("confirm plan", different.conv))?.message).toMatch(/^Done/);
    expect(await Customer.countDocuments({ tenantId, "header.name": "Ravi Twin" })).toBe(2);
    expect((await proposeCustomer({ name: "ravi twin." })).reply).toMatch(/already exists[\s\S]*same name/);
  });

  it("stops a repeated create request, and creates a second one only when the user explicitly says it is new", async () => {
    const first = await proposeCustomer({ name: "Repeat Co", email: "hello@repeat.co" });
    await ask("confirm plan", first.conv);
    const again = await proposeCustomer({ name: "Repeat Co", email: "hello@repeat.co" });
    expect(again.reply).toMatch(/already exists/);
    expect(await plans(again.conv)).toBe(0);
    const confirmedNew = await proposeCustomer({ name: "Repeat Co", email: "hello@repeat.co", confirmNew: true });
    expect(confirmedNew.reply).toMatch(/You confirmed this is a separate customer/);
    expect((await ask("confirm plan", confirmedNew.conv))?.message).toMatch(/^Done/);
    expect(await Customer.countDocuments({ tenantId, "header.name": "Repeat Co" })).toBe(2);
  });

  it("re-checks for duplicates at execution: a matching customer created after the plan stops the step", async () => {
    const { conv } = await proposeCustomer({ name: "Race Co", email: "race@co.in" });
    await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "Race Co" }, contact_details: { email: "race@co.in" } });
    expect((await ask("confirm plan", conv))?.message).toMatch(/^Nothing was changed[\s\S]*already exists/);
    expect(await Customer.countDocuments({ tenantId, "header.name": "Race Co" })).toBe(1);
  });

  it("summarises a dependent invoice step with items, GST, total and the earlier step's customer name", async () => {
    const conv = randomUUID();
    h.callModel.mockResolvedValueOnce(threeSteps("Summary Sunrise", 3));
    const reply = (await ask("xyzzy three steps", conv))?.message ?? "";
    expect(reply).toContain('Create a DRAFT sales invoice for "Summary Sunrise" from step 1: 3 × Chair at ₹5,000 + 18% GST. Total ₹17,700.');
    expect(reply).not.toMatch(/[a-f\d]{24}/);
    expect((await ask("confirm plan", conv))?.message).toMatch(/^Done/);
    const c: any = await Customer.findOne({ tenantId, "header.name": "Summary Sunrise" }).lean();
    expect(((await SalesInvoice.findOne({ tenantId, customerId: c._id }).lean()) as any).totalAmount).toBe(17700); // what the plan showed
  });

  it("never fabricates missing invoice details: asks for a missing price, flags missing GST and quantity", async () => {
    h.callModel.mockResolvedValueOnce(modelCalls(
      { name: "create_customer", args: { name: "Gap Goods" } },
      { name: "create_invoice", args: { customerId: "{{step:1}}", lineItems: [{ name: "Desk", qty: 2 }] } },
    ));
    const conv = randomUUID();
    expect((await ask("xyzzy invoice without price", conv))?.message).toBe("What is the unit price for Desk? Nothing was changed.");
    expect(await plans(conv)).toBe(0);

    h.callModel.mockResolvedValueOnce(modelCalls(
      { name: "create_customer", args: { name: "Gap Goods" } },
      { name: "create_invoice", args: { customerId: "{{step:1}}", lineItems: [{ name: "Lamp", unitPrice: 400 }] } },
    ));
    const reply = (await ask("xyzzy invoice without gst", randomUUID()))?.message ?? "";
    expect(reply).toContain("1 × Lamp at ₹400. Total ₹400.");
    expect(reply).not.toMatch(/Lamp at ₹400 \+/);
    expect(reply).toContain("GST not given for Lamp: saved as 0%. Quantity not given for Lamp: 1 will be used.");
  });
});

describe("Existing customer-draft chat flow: duplicate warning", () => {
  it("lists a likely existing customer in a complete draft, and leaves drafts without a match unchanged", async () => {
    await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "Draft Dupe Traders", displayName: "Draft Dupe Traders" }, contact_details: { email: "orders@draftdupe.in" } });
    const warned = (await ask("Create a customer named Draft Dupe Traders, company", randomUUID()))?.message ?? "";
    expect(warned).toMatch(/^Customer draft — not saved/);
    expect(warned).toMatch(/Possible existing customer in your workspace:\n- Draft Dupe Traders, orders@draftdupe\.in \(same name\)\nIf you mean this existing customer, cancel customer\./);
    const clean = (await ask("Create a customer named Brand New Fresh Co, company", randomUUID()))?.message ?? "";
    expect(clean).toMatch(/Confirm customer to save, or cancel customer\.$/);
  });
});

describe("AI brain Phase 3b: draft sales quotes", () => {
  const quoteCall = (args: Record<string, unknown>) => modelCalls({ name: "create_quote", args });
  const desks = [{ name: "Desk", qty: 2, unitPrice: 4000, taxRate: 18 }];

  it("plans a readable draft quote, runs it once on confirmation through createSalesQuote, verifies and audits it", async () => {
    const customer = await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "Quote Qasim" } });
    const conv = randomUUID();
    h.callModel.mockResolvedValueOnce(quoteCall({ customerName: "Quote Qasim", lineItems: desks, reference: "RFQ-7" }));
    const planned = (await ask("xyzzy quote request", conv))?.message ?? "";
    expect(planned).toContain('Create a DRAFT quote for "Quote Qasim": 2 × Desk at ₹4,000 + 18% GST. Total ₹9,440. Saved as a draft; nothing is sent to the customer.');
    expect(planned).not.toMatch(/[a-f\d]{24}/);
    expect(await SalesQuotation.countDocuments({ tenantId, customerId: customer._id })).toBe(0); // nothing before confirmation

    expect((await ask("confirm plan", conv))?.message).toMatch(/^Done[\s\S]*done and verified/);
    const quote: any = await SalesQuotation.findOne({ tenantId, customerId: customer._id }).lean();
    expect(quote).toMatchObject({ status: "draft", totalAmount: 9440, reference: "RFQ-7" });
    expect(quote.quoteNumber).toBeTruthy();
    expect(await CrmAuditLog.countDocuments({ tenantId, record_type: "SalesQuotation", record_id: quote._id })).toBe(1);
    expect((await ask("confirm plan", conv))?.message).toMatch(/no plan waiting/); // run once
  });

  it("strips status, quote number and tenant from model input: always a draft in the user's own workspace", async () => {
    const customer = await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "Quote Injected" } });
    const conv = randomUUID();
    h.callModel.mockResolvedValueOnce(quoteCall({ customerName: "Quote Injected", lineItems: desks, status: "sent", quoteNumber: "HACK-1", tenantId: otherTenant }));
    await ask("xyzzy quote request", conv);
    await ask("confirm plan", conv);
    const quote: any = await SalesQuotation.findOne({ customerId: customer._id }).lean();
    expect(quote).toMatchObject({ tenantId, status: "draft" });
    expect(quote.quoteNumber).not.toBe("HACK-1");
  });

  it("asks instead of guessing when the customer, a price or a valid quantity is missing", async () => {
    h.callModel.mockResolvedValueOnce(quoteCall({ lineItems: desks }));
    expect((await ask("xyzzy quote request", randomUUID()))?.message).toBe("Which customer is this quote for? Nothing was changed.");
    h.callModel.mockResolvedValueOnce(quoteCall({ customerName: "Quote Qasim", lineItems: [{ name: "Desk", qty: 2 }] }));
    expect((await ask("xyzzy quote request", randomUUID()))?.message).toBe("What is the unit price for Desk? Nothing was changed.");
    await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "Quote Qty" } });
    h.callModel.mockResolvedValueOnce(quoteCall({ customerName: "Quote Qty", lineItems: [{ name: "Desk", qty: 0, unitPrice: 10 }] }));
    const invalid = (await ask("xyzzy quote request", randomUUID()))?.message ?? "";
    expect(invalid).toMatch(/Quantity must be greater/);
    expect(invalid).toMatch(/Nothing was changed\.$/);
    expect(await SalesQuotation.countDocuments({ tenantId, "lineItems.name": "Desk", totalAmount: 0 })).toBe(0);
  });

  it("refuses roles without Sales access and never quotes another workspace's customer", async () => {
    h.callModel.mockResolvedValueOnce(quoteCall({ customerName: "Quote Qasim", lineItems: desks }));
    await expect(ask("xyzzy quote request", randomUUID(), { role: "finance", module: "finance" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });

    const foreign = await Customer.create({ tenantId: otherTenant, createdBy: salesUserId, header: { name: "Foreign Quote Co" } });
    h.callModel.mockResolvedValueOnce(quoteCall({ customerId: String(foreign._id), lineItems: desks }));
    expect((await ask("xyzzy quote request", randomUUID()))?.message).toMatch(/couldn't find that customer in your workspace/);
    h.callModel.mockResolvedValueOnce(quoteCall({ customerName: "Foreign Quote Co", lineItems: desks }));
    expect((await ask("xyzzy quote request", randomUUID()))?.message).toMatch(/No customer named "Foreign Quote Co" found/);
    expect(await SalesQuotation.countDocuments({ customerId: foreign._id })).toBe(0);
  });

  it("creates nothing when cancelled, and only one quote when confirmed twice at once", async () => {
    const customer = await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "Quote Twice" } });
    const cancelled = randomUUID();
    h.callModel.mockResolvedValueOnce(quoteCall({ customerName: "Quote Twice", lineItems: desks }));
    await ask("xyzzy quote request", cancelled);
    expect((await ask("cancel plan", cancelled))?.message).toBe("Plan cancelled. Nothing was changed.");
    expect(await SalesQuotation.countDocuments({ tenantId, customerId: customer._id })).toBe(0);

    const conv = randomUUID();
    h.callModel.mockResolvedValueOnce(quoteCall({ customerName: "Quote Twice", lineItems: desks }));
    await ask("xyzzy quote request", conv);
    const results = await Promise.allSettled([ask("confirm plan", conv), ask("confirm plan", conv)]);
    expect(results.filter((r) => r.status === "fulfilled" && /^Done/.test(r.value?.message || ""))).toHaveLength(1);
    expect(await SalesQuotation.countDocuments({ tenantId, customerId: customer._id })).toBe(1);
  });

  it("verifies only a draft quote in the user's own workspace", async () => {
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const customer = await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "Quote Verify" } });
    const conv = randomUUID();
    h.callModel.mockResolvedValueOnce(quoteCall({ customerName: "Quote Verify", lineItems: desks }));
    await ask("xyzzy quote request", conv);
    await ask("confirm plan", conv);
    const quote: any = await SalesQuotation.findOne({ tenantId, customerId: customer._id }).lean();
    const verify = WRITE_TOOLS.create_quote.verify;
    expect(await verify(String(quote._id), {}, tenantId)).toBe(true);
    expect(await verify(String(quote._id), {}, otherTenant)).toBe(false);
    await SalesQuotation.updateOne({ _id: quote._id }, { $set: { status: "sent" } });
    expect(await verify(String(quote._id), {}, tenantId)).toBe(false);
  });

  it("plans a quote for a customer created earlier in the same plan, with the full summary", async () => {
    const conv = randomUUID();
    h.callModel
      .mockResolvedValueOnce(modelCalls({ name: "create_customer", args: { name: "Quote Newco", is_company: true } }))
      .mockResolvedValueOnce(quoteCall({ customerId: "{{step:1}}", lineItems: desks }));
    expect((await ask("xyzzy customer then quote", conv))?.message).toContain('Create a DRAFT quote for "Quote Newco" from step 1: 2 × Desk at ₹4,000 + 18% GST. Total ₹9,440. Saved as a draft; nothing is sent to the customer.');
    expect((await ask("confirm plan", conv))?.message).toMatch(/^Done/);
    const c: any = await Customer.findOne({ tenantId, "header.name": "Quote Newco" }).lean();
    expect(((await SalesQuotation.findOne({ tenantId, customerId: c._id }).lean()) as any).totalAmount).toBe(9440);
  });

  it("is Brain-only: the Command Center neither offers nor accepts create_quote", async () => {
    const { COMMAND_ACTION_TYPES, isCommandAction } = await import("@/lib/ai/commandActions");
    expect(COMMAND_ACTION_TYPES).not.toContain("create_quote");
    expect(isCommandAction("create_quote")).toBe(false);
    expect(isCommandAction("create_invoice")).toBe(true);
  });
});

describe("Routing of combined requests (Brain on) vs single-operation flows", () => {
  const settle = (text: string, opts: Parameters<typeof ask>[2] = {}) => ask(text, randomUUID(), opts).then((r) => ({ message: r?.message ?? null }), (e) => ({ message: `ERROR ${e?.message}` }));
  const COMBINED = [
    "Create a customer and prepare a quotation for them.",
    "Create customer Sunrise Exports and a quote for 3 chairs at 2500",
    "Add a new client Orbit Foods and make a quote for 5 boxes at 200",
    "Create a customer called Triple Co, make a draft invoice for them and add a follow-up task",
    "Create a customer called Quote Pilot Exports and prepare a quotation for them for 10 cartons at 350",
  ];

  it("Brain on: every combined request reaches the Brain (nothing handled by a single-operation flow)", async () => {
    for (const text of COMBINED) {
      h.callModel.mockReset().mockResolvedValue(modelText("Brain handled it."));
      expect((await settle(text)).message, text).toBe("Brain handled it.");
      expect(h.callModel, text).toHaveBeenCalled();
    }
  });

  it("Brain on: single customer and quote requests keep their existing flows (the model is never called)", async () => {
    expect((await settle("Create a customer named Single Route Co, company")).message).toMatch(/^Customer draft — not saved/);
    expect((await settle("Make a quote for Nobody Known Ltd")).message).not.toBe("Here is the plan.");
    expect(h.callModel).not.toHaveBeenCalled();
  });

  it("Brain off: combined quote phrasing keeps the legacy quote flow; approved fixes stop the wrong drafts; the model is never called", async () => {
    delete process.env.AI_BRAIN_ENABLED;
    const legacyQuote = await settle("Create customer Sunrise Exports and a quote for 3 chairs at 2500");
    expect(legacyQuote.message).not.toBeNull(); // still handled by the existing quote-draft flow
    expect((await settle("Create a customer named Off Route Co, company")).message).toMatch(/^Customer draft — not saved/);
    // Approved fix 2: no longer an empty customer-only draft.
    expect((await settle("Create a quotation for Acme Trading for 1 desk at 4000 and send it to the customer by email")).message).toBeNull();
    expect((await settle("Create a customer and prepare a quotation for them.")).message).toBeNull();
    // Approved fix 3: names and quote numbers no longer start a quote draft.
    expect((await settle("Create a quotation for Foreign Quote Co for 2 desks at 4000")).message).toBeNull();
    expect((await settle("Create a quotation for Acme Trading for 1 desk. Set its quote number to QT-HACK-99")).message).toBeNull();
    expect(h.callModel).not.toHaveBeenCalled();
  });

  it("Brain on: a combined customer + quote request becomes one ordered plan that runs once", async () => {
    const conv = randomUUID();
    h.callModel
      .mockResolvedValueOnce(modelCalls({ name: "create_customer", args: { name: "Routed Combo Co", is_company: true } }))
      .mockResolvedValueOnce(modelCalls({ name: "create_quote", args: { customerId: "{{step:1}}", lineItems: [{ name: "Chair", qty: 3, unitPrice: 2500, taxRate: 18 }] } }));
    const planned = (await ask("Create customer Routed Combo Co and a quote for 3 chairs at 2500 with 18% GST", conv))?.message ?? "";
    expect(planned).toMatch(/1\. Create a new company customer "Routed Combo Co"[\s\S]*2\. Create a DRAFT quote for "Routed Combo Co" from step 1/);
    expect((await ask("confirm plan", conv))?.message).toMatch(/^Done\. All 2 steps/);
    expect((await ask("confirm plan", conv))?.message).toMatch(/no plan waiting/);
    const c: any = await Customer.findOne({ tenantId, "header.name": "Routed Combo Co" }).lean();
    expect(await Customer.countDocuments({ tenantId, "header.name": "Routed Combo Co" })).toBe(1);
    expect(await SalesQuotation.countDocuments({ tenantId, customerId: c._id })).toBe(1);
  });
});

describe("AI brain Phase 3b-2: CRM opportunities", () => {
  const oppCall = (args: Record<string, unknown>) => modelCalls({ name: "create_opportunity", args });
  const salesScope = { tenantId, userId: salesUserId, role: "sales" };
  // The Brain checks the user's saved CRM permissions; the reused route checks the session's. Grant both by default.
  const grant = async (perms: string[], session = perms) => {
    await User.updateOne({ _id: salesUserId }, { $set: { permissions: perms } });
    h.auth.mockResolvedValue({ user: { tenantId, id: salesUserId, role: "sales", permissions: session } });
  };
  const original = process.env.ENFORCE_RBAC;
  beforeEach(async () => { delete process.env.ENFORCE_RBAC; await grant(["opportunity.create"]); });
  afterEach(async () => { await User.updateOne({ _id: salesUserId }, { $set: { permissions: [] } }); if (original !== undefined) process.env.ENFORCE_RBAC = original; });

  it("plans a readable opportunity, creates it once through the existing route, audits and verifies it", async () => {
    const acct = await CrmAccount.create({ tenantId, company_name: "Opp Labs", createdBy: salesUserId });
    const conv = randomUUID();
    h.callModel.mockResolvedValueOnce(oppCall({ deal_name: "Labs Expansion", accountName: "opp labs", amount: 250000, stage: "negotiation", expected_close_date: "2026-12-15", probability: 60 }));
    const planned = (await ask("xyzzy opportunity request", conv))?.message ?? "";
    expect(planned).toContain('Create a CRM opportunity "Labs Expansion" for account "Opp Labs": ₹2,50,000, stage Negotiation, expected close 2026-12-15, 60% probability. Owner: you.');
    expect(planned).not.toMatch(/[a-f\d]{24}/);
    expect(await CrmOpportunity.countDocuments({ tenantId, deal_name: "Labs Expansion" })).toBe(0);

    expect((await ask("confirm plan", conv))?.message).toMatch(/^Done[\s\S]*done and verified/);
    const opp: any = await CrmOpportunity.findOne({ tenantId, deal_name: "Labs Expansion" }).lean();
    expect(opp).toMatchObject({ stage: "Negotiation", amount: 250000, probability: 60 });
    expect(String(opp.account_id)).toBe(String(acct._id));
    expect(String(opp.owner_id)).toBe(salesUserId);
    expect(String(opp.createdBy)).toBe(salesUserId);
    expect(await CrmAuditLog.countDocuments({ tenantId, record_type: "Opportunity", record_id: opp._id })).toBe(1);
    expect((await ask("confirm plan", conv))?.message).toMatch(/no plan waiting/);
  });

  it("sends only allowlisted fields to the route: tenant, owner, creator and other fields cannot be set by the model", async () => {
    await CrmAccount.create({ tenantId, company_name: "Opp Strict", createdBy: salesUserId });
    const conv = randomUUID();
    const intruder = new mongoose.Types.ObjectId().toString();
    h.callModel.mockResolvedValueOnce(oppCall({ deal_name: "Strict Deal", accountName: "Opp Strict", tenantId: otherTenant, owner_id: intruder, createdBy: intruder, is_at_risk: true, win_reason: "forced", stage_history: [] }));
    await ask("xyzzy opportunity request", conv);
    await ask("confirm plan", conv);
    const opp: any = await CrmOpportunity.findOne({ deal_name: "Strict Deal" }).lean();
    expect(opp.tenantId).toBe(tenantId);
    expect(String(opp.owner_id)).toBe(salesUserId);
    expect(String(opp.createdBy)).toBe(salesUserId);
    expect(opp.is_at_risk).toBe(false);
    expect(opp.win_reason).toBeUndefined();
    expect(opp.stage).toBe("Prospecting");
  });

  it("refuses invalid input with a clear question or reason, creating nothing", async () => {
    await CrmAccount.create({ tenantId, company_name: "Opp Invalid", createdBy: salesUserId });
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ deal_name: "No Account" }, /^Which CRM account is this opportunity for\? Nothing was changed\.$/],
      [{ deal_name: "Ghost", accountName: "Nobody Corp" }, /No CRM account named "Nobody Corp"/],
      [{ deal_name: "Bad Stage", accountName: "Opp Invalid", stage: "Won" }, /Stage must be one of: .*Closed Won/],
      [{ deal_name: "Bad Amount", accountName: "Opp Invalid", amount: -5 }, /amount must be a positive number/],
      [{ deal_name: "Bad Prob", accountName: "Opp Invalid", probability: 150 }, /Probability must be between 0 and 100/],
      [{ deal_name: "Bad Date", accountName: "Opp Invalid", expected_close_date: "next week" }, /expected close date must be a date/],
      [{ accountName: "Opp Invalid" }, /What should the opportunity be called\?/],
    ];
    for (const [args, expected] of cases) {
      h.callModel.mockResolvedValueOnce(oppCall(args));
      expect((await ask("xyzzy opportunity request", randomUUID()))?.message, JSON.stringify(args)).toMatch(expected);
    }
    expect(await CrmOpportunity.countDocuments({ tenantId, account_id: { $exists: true }, deal_name: { $in: ["No Account", "Ghost", "Bad Stage", "Bad Amount", "Bad Prob", "Bad Date"] } })).toBe(0);
  });

  it("enforces CRM and module permissions at planning, at execution, and in the reused route", async () => {
    await CrmAccount.create({ tenantId, company_name: "Opp Perms", createdBy: salesUserId });
    const call = oppCall({ deal_name: "Perm Deal", accountName: "Opp Perms" });
    await grant([]);
    h.callModel.mockResolvedValueOnce(call);
    await expect(ask("xyzzy opportunity request", randomUUID())).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    h.callModel.mockResolvedValueOnce(call);
    await expect(ask("xyzzy opportunity request", randomUUID(), { role: "finance", module: "finance" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });

    await grant(["opportunity.create"]);
    const revoked = randomUUID();
    h.callModel.mockResolvedValueOnce(call);
    await ask("xyzzy opportunity request", revoked);
    await grant([]); // revoked before confirming
    expect((await confirmPlan(salesScope, revoked)).message).toMatch(/^Nothing was changed/);

    await grant(["opportunity.create"], []); // saved permission present, but the session lacks it: the route refuses
    const routeRefuses = randomUUID();
    h.callModel.mockResolvedValueOnce(call);
    await ask("xyzzy opportunity request", routeRefuses);
    const refused = (await confirmPlan(salesScope, routeRefuses)).message;
    expect(refused).toMatch(/^Nothing was changed[\s\S]*NOT done: Your CRM permissions don't allow creating opportunities\.$/m);
    expect(refused).not.toContain(".."); // error text ending in "." gets one full stop, not two
    expect(await CrmOpportunity.countDocuments({ tenantId, deal_name: "Perm Deal" })).toBe(0);
  });

  it("never links an opportunity to another workspace's account", async () => {
    const foreign = await CrmAccount.create({ tenantId: otherTenant, company_name: "Opp Foreign", createdBy: salesUserId });
    h.callModel.mockResolvedValueOnce(oppCall({ deal_name: "Foreign Deal", accountId: String(foreign._id) }));
    expect((await ask("xyzzy opportunity request", randomUUID()))?.message).toMatch(/couldn't find that account in your workspace/);
    h.callModel.mockResolvedValueOnce(oppCall({ deal_name: "Foreign Deal", accountName: "Opp Foreign" }));
    expect((await ask("xyzzy opportunity request", randomUUID()))?.message).toMatch(/No CRM account named "Opp Foreign"/);
    expect(await CrmOpportunity.countDocuments({ deal_name: "Foreign Deal" })).toBe(0);
  });

  it("creates nothing when cancelled, and exactly one opportunity when confirmed twice at once", async () => {
    await CrmAccount.create({ tenantId, company_name: "Opp Twice", createdBy: salesUserId });
    const cancelled = randomUUID();
    h.callModel.mockResolvedValueOnce(oppCall({ deal_name: "Twice Deal", accountName: "Opp Twice" }));
    await ask("xyzzy opportunity request", cancelled);
    expect((await ask("cancel plan", cancelled))?.message).toBe("Plan cancelled. Nothing was changed.");
    expect(await CrmOpportunity.countDocuments({ tenantId, deal_name: "Twice Deal" })).toBe(0);

    const conv = randomUUID();
    h.callModel.mockResolvedValueOnce(oppCall({ deal_name: "Twice Deal", accountName: "Opp Twice" }));
    await ask("xyzzy opportunity request", conv);
    const results = await Promise.allSettled([ask("confirm plan", conv), ask("confirm plan", conv)]);
    expect(results.filter((r) => r.status === "fulfilled" && /^Done/.test(r.value?.message || ""))).toHaveLength(1);
    expect(await CrmOpportunity.countDocuments({ tenantId, deal_name: "Twice Deal" })).toBe(1);
  });

  it("verifies only an opportunity in the user's own workspace, and stays Brain-only", async () => {
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const { COMMAND_ACTION_TYPES, isCommandAction } = await import("@/lib/ai/commandActions");
    const acct = await CrmAccount.create({ tenantId, company_name: "Opp Verify", createdBy: salesUserId });
    const opp = await CrmOpportunity.create({ tenantId, deal_name: "Verify Deal", account_id: acct._id, owner_id: salesUserId, createdBy: salesUserId });
    expect(await WRITE_TOOLS.create_opportunity.verify(String(opp._id), {}, tenantId)).toBe(true);
    expect(await WRITE_TOOLS.create_opportunity.verify(String(opp._id), {}, otherTenant)).toBe(false);
    expect(COMMAND_ACTION_TYPES).not.toContain("create_opportunity");
    expect(isCommandAction("create_opportunity")).toBe(false);
  });
});

describe("AI brain Phase 3b-3: CRM accounts", () => {
  const acctCall = (args: Record<string, unknown>) => modelCalls({ name: "create_account", args });
  const salesScope = { tenantId, userId: salesUserId, role: "sales" };
  const grant = async (perms: string[], session = perms) => {
    await User.updateOne({ _id: salesUserId }, { $set: { permissions: perms } });
    h.auth.mockResolvedValue({ user: { tenantId, id: salesUserId, role: "sales", permissions: session } });
  };
  const plans = (conv: string) => AiCommandProposal.countDocuments({ tenantId, actionType: "ai_plan", "params.conversationId": conv });
  const propose = async (args: Record<string, unknown>, conv = randomUUID()) => {
    h.callModel.mockResolvedValueOnce(acctCall(args));
    return { conv, reply: (await ask("xyzzy account request", conv))?.message ?? "" };
  };
  const original = process.env.ENFORCE_RBAC;
  beforeEach(async () => { delete process.env.ENFORCE_RBAC; await grant(["account.create", "opportunity.create"]); });
  afterEach(async () => { await User.updateOne({ _id: salesUserId }, { $set: { permissions: [] } }); if (original !== undefined) process.env.ENFORCE_RBAC = original; });

  it("plans a readable account, creates it once through the existing route, writes the audit entry and verifies it", async () => {
    const { conv, reply } = await propose({ company_name: "Acct Alpha Industries", type: "customer", industry: "Manufacturing", size: "51-200", segment: "strategic", website: "https://www.alpha-ind.in", tax_id: "27aapfu0939f1zv" });
    expect(reply).toContain('Create a CRM account "Acct Alpha Industries" (Customer, Manufacturing, 51-200 employees, Strategic, tax id 27AAPFU0939F1ZV, https://www.alpha-ind.in). Owner: you.');
    expect(reply).not.toMatch(/[a-f\d]{24}/);
    expect(await CrmAccount.countDocuments({ tenantId, company_name: "Acct Alpha Industries" })).toBe(0);

    expect((await ask("confirm plan", conv))?.message).toMatch(/^Done[\s\S]*done and verified/);
    const acct: any = await CrmAccount.findOne({ tenantId, company_name: "Acct Alpha Industries" }).lean();
    expect(acct).toMatchObject({ type: "Customer", industry: "Manufacturing", size: "51-200", segment: "Strategic", tax_id: "27AAPFU0939F1ZV" });
    expect(String(acct.owner_id)).toBe(salesUserId);
    expect(String(acct.createdBy)).toBe(salesUserId);
    expect(await CrmAuditLog.countDocuments({ tenantId, record_type: "Account", record_id: acct._id, action: "created" })).toBe(1);
    expect((await ask("confirm plan", conv))?.message).toMatch(/no plan waiting/);
  });

  it("sends only allowlisted fields: workspace, owner, creator, scores, values, tags and status can't be set", async () => {
    const intruder = new mongoose.Types.ObjectId().toString();
    const { conv } = await propose({ company_name: "Acct Strict Ltd", tenantId: otherTenant, owner_id: intruder, createdBy: intruder, account_health_score: 99, lifetime_value: 1000000, tags: ["vip"], status: "Churned" });
    await ask("confirm plan", conv);
    const acct: any = await CrmAccount.findOne({ company_name: "Acct Strict Ltd" }).lean();
    expect(acct).toMatchObject({ tenantId, status: "Active", account_health_score: 0, lifetime_value: 0 });
    expect(acct.tags ?? []).toEqual([]);
    expect(String(acct.owner_id)).toBe(salesUserId);
    expect(String(acct.createdBy)).toBe(salesUserId);
  });

  it("refuses missing or invalid fields with a clear reason, creating nothing", async () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ industry: "Retail" }, /^What is the account's company name\? Nothing was changed\.$/],
      [{ company_name: "Acct Bad Type", type: "Friend" }, /type must be one of: Prospect, Customer/],
      [{ company_name: "Acct Bad Size", size: "huge" }, /size must be one of/],
      [{ company_name: "Acct Bad Site", website: "not a site" }, /doesn't look like a web address/],
      [{ company_name: "Acct Bad Tax", tax_id: "12" }, /tax id \(GSTIN\) should be/],
    ];
    for (const [args, expected] of cases) expect((await propose(args)).reply, JSON.stringify(args)).toMatch(expected);
    expect(await CrmAccount.countDocuments({ tenantId, company_name: /^Acct Bad/ })).toBe(0);
  });

  it("detects likely duplicates in the workspace by tax id, website and name, never changing the existing account", async () => {
    const existing = await CrmAccount.create({ tenantId, company_name: "Dup Account Co", tax_id: "29ABCDE1234F1Z5", website: "dupacc.in", createdBy: salesUserId });
    const byTax = await propose({ company_name: "Totally Other Name", tax_id: "29abcde1234f1z5" });
    expect(byTax.reply).toMatch(/already exists[\s\S]*Dup Account Co[\s\S]*same tax id[\s\S]*existing account, or should I create a separate new one\? Nothing was changed\./);
    expect(await plans(byTax.conv)).toBe(0);
    expect((await propose({ company_name: "Another Name", website: "https://www.dupacc.in/about" })).reply).toContain("same website");
    expect((await propose({ company_name: "dup account co" })).reply).toMatch(/exact name already exists[\s\S]*doesn't allow two accounts with the same name/);
    expect((await propose({ company_name: "dup account co", confirmNew: true })).reply).toMatch(/exact name already exists/); // can't be overridden
    expect((await propose({ company_name: "Dup Account Co Pvt. Ltd." })).reply).toMatch(/already exists[\s\S]*similar name/);
    expect(await CrmAccount.countDocuments({ _id: existing._id, company_name: "Dup Account Co", tax_id: "29ABCDE1234F1Z5" })).toBe(1);
  });

  it("allows a legitimate similarly named account with a different tax id, or when the user confirms it is new", async () => {
    await CrmAccount.create({ tenantId, company_name: "Twin Traders", tax_id: "27TWINA1111A1Z1", createdBy: salesUserId });
    const different = await propose({ company_name: "Twin Traders Pvt Ltd", tax_id: "27TWINB2222B2Z2" });
    expect(different.reply).toMatch(/similarly named account exists with a different tax id or website/);
    expect((await ask("confirm plan", different.conv))?.message).toMatch(/^Done/);
    const confirmed = await propose({ company_name: "Twin Traders LLP", confirmNew: true });
    expect(confirmed.reply).toMatch(/You confirmed this is a separate account/);
    expect((await ask("confirm plan", confirmed.conv))?.message).toMatch(/^Done/);
    expect(await CrmAccount.countDocuments({ tenantId, company_name: /^Twin Traders/ })).toBe(3);
  });

  it("is isolated per workspace: another workspace's same-named account is neither seen nor changed", async () => {
    const foreign = await CrmAccount.create({ tenantId: otherTenant, company_name: "Elsewhere Accounts Ltd", tax_id: "07ELSEW1234E1Z9", createdBy: salesUserId });
    const { conv, reply } = await propose({ company_name: "Elsewhere Accounts Ltd", tax_id: "07ELSEW1234E1Z9" });
    expect(reply).toMatch(/^Here's what I'll do/);
    expect(reply).not.toMatch(/already exists|similar/);
    expect((await ask("confirm plan", conv))?.message).toMatch(/^Done/);
    expect(await CrmAccount.countDocuments({ tenantId, company_name: "Elsewhere Accounts Ltd" })).toBe(1);
    expect(((await CrmAccount.findById(foreign._id).lean()) as any).tenantId).toBe(otherTenant);
  });

  it("re-checks for duplicates at execution: an account created after the plan stops the step", async () => {
    const { conv } = await propose({ company_name: "Race Account Ltd" });
    await CrmAccount.create({ tenantId, company_name: "Race Account Ltd", createdBy: salesUserId });
    expect((await ask("confirm plan", conv))?.message).toMatch(/^Nothing was changed[\s\S]*exact name already exists/);
    expect(await CrmAccount.countDocuments({ tenantId, company_name: "Race Account Ltd" })).toBe(1);
  });

  it("enforces CRM and module permissions at planning, at execution, and in the reused route", async () => {
    const args = { company_name: "Acct Perms Ltd" };
    await grant([]);
    h.callModel.mockResolvedValueOnce(acctCall(args));
    await expect(ask("xyzzy account request", randomUUID())).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    h.callModel.mockResolvedValueOnce(acctCall(args));
    await expect(ask("xyzzy account request", randomUUID(), { role: "finance", module: "finance" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });

    await grant(["account.write"]); // the route's OR-list: account.create OR account.write
    const revoked = (await propose(args)).conv;
    await grant([]);
    expect((await confirmPlan(salesScope, revoked)).message).toMatch(/^Nothing was changed/);

    await grant(["account.create"], []); // saved permission present, session lacks it: the route refuses
    const routeRefuses = (await propose(args)).conv;
    const refused = (await confirmPlan(salesScope, routeRefuses)).message;
    expect(refused).toMatch(/NOT done: Your CRM permissions don't allow creating accounts\.$/m);
    expect(await CrmAccount.countDocuments({ tenantId, company_name: "Acct Perms Ltd" })).toBe(0);
  });

  it("creates nothing when cancelled, and exactly one account when confirmed twice at once", async () => {
    const cancelled = (await propose({ company_name: "Acct Twice Ltd" })).conv;
    expect((await ask("cancel plan", cancelled))?.message).toBe("Plan cancelled. Nothing was changed.");
    expect(await CrmAccount.countDocuments({ tenantId, company_name: "Acct Twice Ltd" })).toBe(0);
    const conv = (await propose({ company_name: "Acct Twice Ltd" })).conv;
    const results = await Promise.allSettled([ask("confirm plan", conv), ask("confirm plan", conv)]);
    expect(results.filter((r) => r.status === "fulfilled" && /^Done/.test(r.value?.message || ""))).toHaveLength(1);
    expect(await CrmAccount.countDocuments({ tenantId, company_name: "Acct Twice Ltd" })).toBe(1);
    expect(await CrmAuditLog.countDocuments({ tenantId, record_type: "Account", new_value: "Acct Twice Ltd" })).toBe(1);
  });

  it("plans a new account and an opportunity for it as one ordered plan", async () => {
    const conv = randomUUID();
    h.callModel
      .mockResolvedValueOnce(acctCall({ company_name: "Fresh Account Ltd", type: "Prospect" }))
      .mockResolvedValueOnce(modelCalls({ name: "create_opportunity", args: { deal_name: "Fresh Deal", accountId: "{{step:1}}", amount: 50000 } }));
    const reply = (await ask("xyzzy account and deal", conv))?.message ?? "";
    expect(reply).toContain('2. Create a CRM opportunity "Fresh Deal" for account "Fresh Account Ltd" from step 1: ₹50,000. Owner: you.');
    expect((await ask("confirm plan", conv))?.message).toMatch(/^Done\. All 2 steps/);
    const acct: any = await CrmAccount.findOne({ tenantId, company_name: "Fresh Account Ltd" }).lean();
    expect(await CrmOpportunity.countDocuments({ tenantId, deal_name: "Fresh Deal", account_id: acct._id })).toBe(1);
  });

  it("verifies only an account in the user's own workspace, and stays out of the Command Center", async () => {
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const { COMMAND_ACTION_TYPES, isCommandAction } = await import("@/lib/ai/commandActions");
    const acct = await CrmAccount.create({ tenantId, company_name: "Acct Verify Ltd", createdBy: salesUserId });
    expect(await WRITE_TOOLS.create_account.verify(String(acct._id), {}, tenantId)).toBe(true);
    expect(await WRITE_TOOLS.create_account.verify(String(acct._id), {}, otherTenant)).toBe(false);
    expect(COMMAND_ACTION_TYPES).not.toContain("create_account");
    expect(isCommandAction("create_account")).toBe(false);
  });
});

describe("AI brain Phase 3b-4: CRM contacts and draft sales orders", () => {
  const salesScope = { tenantId, userId: salesUserId, role: "sales" };
  const grant = async (perms: string[], session = perms) => {
    await User.updateOne({ _id: salesUserId }, { $set: { permissions: perms } });
    h.auth.mockResolvedValue({ user: { tenantId, id: salesUserId, role: "sales", permissions: session } });
  };
  const plans = (conv: string) => AiCommandProposal.countDocuments({ tenantId, actionType: "ai_plan", "params.conversationId": conv });
  const propose = async (name: string, args: Record<string, unknown>, opts: Parameters<typeof ask>[2] = {}) => {
    const conv = randomUUID();
    h.callModel.mockResolvedValueOnce(modelCalls({ name, args }));
    return { conv, reply: (await ask("xyzzy brain request", conv, opts))?.message ?? "" };
  };
  const original = process.env.ENFORCE_RBAC;
  beforeEach(async () => { delete process.env.ENFORCE_RBAC; await grant(["contact.create"]); });
  afterEach(async () => { await User.updateOne({ _id: salesUserId }, { $set: { permissions: [] } }); if (original !== undefined) process.env.ENFORCE_RBAC = original; });

  it("contact: plans, creates once through the existing route with only allowlisted fields, audits and verifies", async () => {
    const acct = await CrmAccount.create({ tenantId, company_name: "Contact Co", createdBy: salesUserId });
    const intruder = new mongoose.Types.ObjectId().toString();
    const { conv, reply } = await propose("create_contact", { first_name: "Asha", last_name: "Rao", accountName: "contact co", email: "Asha@ContactCo.in", mobile: "+91 98450 11122", designation: "CFO", role_in_buying: "finance contact", tenantId: otherTenant, createdBy: intruder, opt_in_status: false });
    expect(reply).toContain('Create a CRM contact "Asha Rao" at "Contact Co" (CFO, asha@contactco.in, +91 98450 11122, Finance Contact).');
    expect(reply).not.toMatch(/[a-f\d]{24}/);
    expect((await ask("confirm plan", conv))?.message).toMatch(/^Done[\s\S]*done and verified/);
    expect((await ask("confirm plan", conv))?.message).toMatch(/no plan waiting/);
    const c: any = await CrmContact.findOne({ tenantId, first_name: "Asha", last_name: "Rao" }).lean();
    expect(c).toMatchObject({ email: "asha@contactco.in", designation: "CFO", role_in_buying: "Finance Contact", opt_in_status: true });
    expect(String(c.account_id)).toBe(String(acct._id));
    expect(String(c.createdBy)).toBe(salesUserId);
    expect(await CrmAuditLog.countDocuments({ tenantId, record_type: "Contact", record_id: c._id })).toBe(1);
  });

  it("contact: refuses invalid input, other workspaces' accounts and missing permissions; detects duplicates", async () => {
    await CrmAccount.create({ tenantId, company_name: "Contact Dup Co", createdBy: salesUserId });
    const foreign = await CrmAccount.create({ tenantId: otherTenant, company_name: "Contact Foreign Co", createdBy: salesUserId });
    expect((await propose("create_contact", { first_name: "Solo", accountName: "Contact Dup Co" })).reply).toMatch(/first and last name\? Nothing was changed\./);
    expect((await propose("create_contact", { first_name: "No", last_name: "Account" })).reply).toMatch(/Which CRM account is this contact for\?/);
    expect((await propose("create_contact", { first_name: "Bad", last_name: "Mail", accountName: "Contact Dup Co", email: "not-an-email" })).reply).toMatch(/email address doesn't look valid/);
    expect((await propose("create_contact", { first_name: "X", last_name: "Y", accountId: String(foreign._id) })).reply).toMatch(/couldn't find that account in your workspace/);

    const first = await propose("create_contact", { first_name: "Ravi", last_name: "Dup", accountName: "Contact Dup Co", email: "ravi@dup.in" });
    await ask("confirm plan", first.conv);
    const byEmail = await propose("create_contact", { first_name: "Other", last_name: "Person", accountName: "Contact Dup Co", email: "RAVI@dup.in" });
    expect(byEmail.reply).toMatch(/already exists[\s\S]*Ravi Dup \(Contact Dup Co\)[\s\S]*same email/);
    expect(await plans(byEmail.conv)).toBe(0);
    expect((await propose("create_contact", { first_name: "ravi", last_name: "dup", accountName: "Contact Dup Co" })).reply).toMatch(/same name, same account/);

    await grant([]);
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_contact", args: { first_name: "No", last_name: "Perm", accountName: "Contact Dup Co" } }));
    await expect(ask("xyzzy brain request", randomUUID())).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(await CrmContact.countDocuments({ tenantId, last_name: { $in: ["Mail", "Account", "Y", "Person", "Perm"] } })).toBe(0);
  });

  it("sales order: plans a readable draft, creates exactly one through the existing route even if confirmed twice, audits and verifies", async () => {
    const customer = await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "SO Shah" } });
    const { conv, reply } = await propose("create_sales_order", { customerName: "SO Shah", lineItems: [{ name: "Desk", qty: 2, unitPrice: 4000, taxRate: 18 }], referenceNumber: "PO-77", status: "confirmed", number: "SO-HACK", salespersonId: new mongoose.Types.ObjectId().toString() });
    expect(reply).toContain('Create a DRAFT sales order for "SO Shah": 2 × Desk at ₹4,000 + 18% GST. Total ₹9,440. Saved as a draft; nothing is confirmed or shipped.');
    expect(reply).not.toMatch(/[a-f\d]{24}/);
    const results = await Promise.allSettled([ask("confirm plan", conv), ask("confirm plan", conv)]);
    expect(results.filter((r) => r.status === "fulfilled" && /^Done/.test(r.value?.message || ""))).toHaveLength(1);
    const orders: any[] = await SaleOrder.find({ tenantId, "header.partnerId": customer._id }).lean();
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({ salesOrderStatus: "draft", totals: expect.objectContaining({ amountTotal: 9440 }), otherInfo: expect.objectContaining({ clientOrderRef: "PO-77" }) });
    expect(orders[0].header.name).not.toBe("SO-HACK");
    expect(orders[0].otherInfo.salespersonId).toBeUndefined();
    expect(await CrmAuditLog.countDocuments({ tenantId, record_type: "SaleOrder", record_id: orders[0]._id })).toBe(1);
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    expect(await WRITE_TOOLS.create_sales_order.verify(String(orders[0]._id), {}, otherTenant)).toBe(false);
  });

  it("sales order: refuses missing prices, other workspaces' customers and roles without Sales; cancel creates nothing; dependent totals match", async () => {
    const foreign = await Customer.create({ tenantId: otherTenant, createdBy: salesUserId, header: { name: "SO Foreign" } });
    expect((await propose("create_sales_order", { customerName: "SO Shah", lineItems: [{ name: "Desk", qty: 2 }] })).reply).toBe("What is the unit price for Desk? Nothing was changed.");
    expect((await propose("create_sales_order", { customerId: String(foreign._id), lineItems: [{ name: "Desk", qty: 1, unitPrice: 10 }] })).reply).toMatch(/couldn't find that customer in your workspace/);
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_sales_order", args: { customerName: "SO Shah", lineItems: [{ name: "Desk", qty: 1, unitPrice: 10 }] } }));
    await expect(ask("xyzzy brain request", randomUUID(), { role: "finance", module: "finance" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });

    await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "SO Cancel" } });
    const cancelled = await propose("create_sales_order", { customerName: "SO Cancel", lineItems: [{ name: "Lamp", qty: 1, unitPrice: 500 }] });
    expect((await ask("cancel plan", cancelled.conv))?.message).toBe("Plan cancelled. Nothing was changed.");

    const conv = randomUUID();
    h.callModel
      .mockResolvedValueOnce(modelCalls({ name: "create_customer", args: { name: "SO Newco", is_company: true } }))
      .mockResolvedValueOnce(modelCalls({ name: "create_sales_order", args: { customerId: "{{step:1}}", lineItems: [{ name: "Chair", qty: 3, unitPrice: 2500, taxRate: 18 }] } }));
    expect((await ask("xyzzy customer then order", conv))?.message).toContain('Create a DRAFT sales order for "SO Newco" from step 1: 3 × Chair at ₹2,500 + 18% GST. Total ₹8,850.');
    await ask("confirm plan", conv);
    const c: any = await Customer.findOne({ tenantId, "header.name": "SO Newco" }).lean();
    expect(((await SaleOrder.findOne({ tenantId, "header.partnerId": c._id }).lean()) as any).totals.amountTotal).toBe(8850);
    expect(await SaleOrder.countDocuments({ "header.partnerId": foreign._id })).toBe(0);
  });

  it("contacts and sales orders stay out of the Command Center", async () => {
    const { COMMAND_ACTION_TYPES, isCommandAction } = await import("@/lib/ai/commandActions");
    for (const a of ["create_contact", "create_sales_order"]) {
      expect(COMMAND_ACTION_TYPES).not.toContain(a);
      expect(isCommandAction(a)).toBe(false);
    }
  });
});

describe("AI brain Phase 4 batch 1-2: inventory and purchasing reads", () => {
  const scope = (role: string) => ({ tenantId, userId: salesUserId, role });

  it("looks up warehouses and products, and separates receipts from deliveries, within the workspace", async () => {
    await Warehouse.create({ createdBy: salesUserId, tenantId, warehouseCode: "WH-P4", name: "P4 Central", capacity: 1000, location: "Pune" });
    await Warehouse.create({ createdBy: salesUserId, tenantId: otherTenant, warehouseCode: "WH-P4", name: "P4 Central", capacity: 5, location: "Elsewhere" });
    const desk = await Product.create({ createdBy: salesUserId, tenantId, header: { name: "P4 Steel Desk" }, tab_general_information: { type: "consu", default_code: "P4-DESK", list_price: 9000, standard_price: 6000 } });
    for (const [tenant, op, name] of [[tenantId, "incoming", "WH/IN/P4-1"], [tenantId, "outgoing", "WH/OUT/P4-1"], [otherTenant, "incoming", "WH/IN/P4-X"]] as const) {
      await StockTransfer.create({ tenantId: tenant, header: { name, operationType: op }, operations_tab: [{ productId: desk._id, demand: 1 }] });
    }
    const wh: any = await runReadTool("inventory_lookup", { entity: "warehouse", name: "P4 Central" }, scope("inventory"));
    expect(wh.rows).toEqual([expect.objectContaining({ name: "P4 Central", code: "WH-P4", location: "Pune" })]);
    const prod: any = await runReadTool("inventory_lookup", { entity: "product", name: "P4-DESK" }, scope("inventory"));
    expect(prod.rows).toEqual([expect.objectContaining({ name: "P4 Steel Desk", salePrice: 9000, cost: 6000 })]);
    const receipts: any = await runReadTool("inventory_lookup", { entity: "receipt", name: "P4" }, scope("inventory"));
    expect(receipts.rows.map((r: any) => r.number)).toEqual(["WH/IN/P4-1"]);
    const deliveries: any = await runReadTool("inventory_lookup", { entity: "delivery", name: "P4" }, scope("inventory"));
    expect(deliveries.rows.map((r: any) => r.number)).toEqual(["WH/OUT/P4-1"]);
  });

  it("reports on-hand stock from the same ledger total as the stock screen, per workspace; non-inventory roles are refused", async () => {
    const lamp = await Product.create({ createdBy: salesUserId, tenantId, header: { name: "P4 Lamp" }, tab_general_information: { type: "consu", default_code: "P4-LAMP" } });
    for (const [tenant, quantity, type] of [[tenantId, 50, "in"], [tenantId, -12, "out"], [tenantId, -3, "adjustment"], [otherTenant, 999, "in"]] as const) {
      await Stock.create({ tenantId: tenant, product: lamp._id, quantity, type, reference: "P4-TEST" });
    }
    const level: any = await runReadTool("stock_level", { product: "P4 Lamp" }, scope("inventory"));
    expect(level.rows).toEqual([expect.objectContaining({ name: "P4 Lamp", code: "P4-LAMP", onHand: 35 })]);
    expect(((await runReadTool("stock_level", {}, scope("inventory"))) as any).error).toMatch(/Which product/);
    await expect(runReadTool("stock_level", { product: "P4 Lamp" }, scope("sales"))).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("looks up purchase orders by supplier name with receipt progress, and suppliers with order counts, finance-gated", async () => {
    const supplier = await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "P4 Steel Supplies" } });
    const item = await Product.create({ createdBy: salesUserId, tenantId, header: { name: "P4 Sheet" }, tab_general_information: { type: "consu" } });
    await PurchaseOrder.create({ tenantId, name: "PO/P4/1", partnerId: supplier._id, createdBy: salesUserId, status: "approved", totals: { amountTotal: 50000 },
      orderLines: [{ productId: item._id, name: "P4 Sheet", productQty: 10, receivedQty: 4, priceUnit: 5000, priceSubtotal: 50000 }] });
    await PurchaseOrder.create({ tenantId, name: "PO/P4/2", partnerId: supplier._id, createdBy: salesUserId, status: "closed", totals: { amountTotal: 1000 },
      orderLines: [{ productId: item._id, name: "P4 Sheet", productQty: 1, receivedQty: 1, priceUnit: 1000, priceSubtotal: 1000 }] });
    const foreignSupplier = await Customer.create({ tenantId: otherTenant, createdBy: salesUserId, header: { name: "P4 Steel Supplies" } });
    await PurchaseOrder.create({ tenantId: otherTenant, name: "PO/P4/X", partnerId: foreignSupplier._id, createdBy: salesUserId, orderLines: [{ productId: item._id, name: "x", priceUnit: 1, priceSubtotal: 1 }] });

    const pos: any = await runReadTool("purchase_lookup", { entity: "purchase_order", linkedTo: { field: "supplierId", name: "P4 Steel Supplies" } }, scope("finance"));
    expect(pos.rows.map((r: any) => r.number).sort()).toEqual(["PO/P4/1", "PO/P4/2"]);
    const open = pos.rows.find((r: any) => r.number === "PO/P4/1");
    expect(open).toMatchObject({ status: "approved", total: 50000, supplierId: String(supplier._id) });
    expect(open.lines[0]).toMatchObject({ productQty: 10, receivedQty: 4 });
    const suppliers: any = await runReadTool("supplier_lookup", { name: "P4 Steel" }, scope("finance"));
    expect(suppliers.rows).toEqual([expect.objectContaining({ id: String(supplier._id), purchaseOrders: 2, openPurchaseOrders: 1 })]);
    await expect(runReadTool("purchase_lookup", { entity: "purchase_order" }, scope("inventory"))).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("lets Inventory users reach the Brain from the Inventory chat only while it is on, with inventory tools", async () => {
    const invUser = new mongoose.Types.ObjectId().toString();
    const invChat = () => tryErpAssistant({ tenantId, userId: invUser, role: "inventory", module: "inventory", conversationId: randomUUID(), text: "how many units of P4 Lamp do we have?", requestId: randomUUID(), brainOnly: true });
    delete process.env.AI_BRAIN_ENABLED;
    expect(await invChat()).toBeNull();
    expect(h.callModel).not.toHaveBeenCalled();
    process.env.AI_BRAIN_ENABLED = "true";
    h.callModel.mockResolvedValueOnce(modelText("You have 35 units."));
    expect((await invChat())?.message).toBe("You have 35 units.");
    expect((h.callModel.mock.calls[0][4].tools as { name: string }[]).map((t) => t.name).sort()).toEqual(["create_goods_receipt", "create_stock_adjustment", "inventory_lookup", "search", "stock_level"]);
  });
});

describe("AI brain Phase 4 batch 3: draft purchase orders", () => {
  const financeScope = { tenantId, userId: salesUserId, role: "finance" };
  const asFinance = { role: "finance", module: "finance" } as const;
  const product = (name: string, extra: Record<string, unknown> = {}, tenant = tenantId) =>
    Product.create({ createdBy: salesUserId, tenantId: tenant, header: { name, ...(extra.header as object) }, tab_general_information: { type: "consu", ...(extra.tab as object) } });
  const propose = async (args: Record<string, unknown>, conv = randomUUID(), opts: Parameters<typeof ask>[2] = asFinance) => {
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_purchase_order", args }));
    return { conv, reply: (await ask("xyzzy purchase request", conv, opts))?.message ?? "" };
  };
  beforeEach(() => { h.auth.mockResolvedValue({ user: { tenantId, id: salesUserId, role: "finance" } }); });

  it("plans a readable draft PO with the route's own totals, creates it once through the existing route, audits and verifies it", async () => {
    const supplier = await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "PO Steel Co" } });
    const sheet = await product("PO Sheet", { tab: { standard_price: 4000 } });
    const bolt = await product("PO Bolt", { tab: { default_code: "PO-BOLT", standard_price: 12.5 } });
    const { conv, reply } = await propose({ supplierName: "po steel co", lines: [{ product: "po sheet", qty: 10, unitPrice: 5000 }, { product: "PO-BOLT", qty: 100 }] });
    expect(reply).toContain('Create a DRAFT purchase order with supplier "PO Steel Co": 10 × PO Sheet at ₹5,000 = ₹50,000; 100 × PO Bolt at ₹12.5 (product cost price) = ₹1,250. Subtotal ₹51,250, tax 18% ₹9,225, total ₹60,475');
    expect(reply).not.toMatch(/[a-f\d]{24}/);
    expect(await PurchaseOrder.countDocuments({ tenantId, partnerId: supplier._id })).toBe(0);

    expect((await ask("confirm plan", conv, asFinance))?.message).toMatch(/^Done[\s\S]*done and verified/);
    expect((await ask("confirm plan", conv, asFinance))?.message).toMatch(/no plan waiting/);
    const po: any = await PurchaseOrder.findOne({ tenantId, partnerId: supplier._id }).lean();
    expect(po).toMatchObject({ status: "draft", totals: { amountUntaxed: 51250, amountTax: 9225, amountTotal: 60475 } });
    expect(po.name).toMatch(/^PO\/\d{4}\/\d{4}$/);
    expect(String(po.createdBy)).toBe(salesUserId);
    expect(po.orderLines.map((l: any) => [String(l.productId), l.productQty, l.priceUnit, l.receivedQty])).toEqual([[String(sheet._id), 10, 5000, 0], [String(bolt._id), 100, 12.5, 0]]);
    expect(await CrmAuditLog.countDocuments({ tenantId, record_type: "PurchaseOrder", record_id: po._id })).toBe(1);
  });

  it("never lets the model set protected fields: status, number, workspace, received quantities", async () => {
    const supplier = await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "PO Strict Co" } });
    await product("PO Strict Item", { tab: { standard_price: 100 } });
    const { conv } = await propose({ supplierName: "PO Strict Co", status: "approved", name: "PO-HACK", tenantId: otherTenant, invoiceIds: [], lines: [{ product: "PO Strict Item", qty: 2, receivedQty: 2, billedQty: 2 }] });
    await ask("confirm plan", conv, asFinance);
    const po: any = await PurchaseOrder.findOne({ partnerId: supplier._id }).lean();
    expect(po).toMatchObject({ tenantId, status: "draft" });
    expect(po.name).not.toBe("PO-HACK");
    expect(po.orderLines[0]).toMatchObject({ receivedQty: 0, billedQty: 0 });
  });

  it("asks or refuses on missing and invalid input, creating nothing", async () => {
    await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "PO Input Co" } });
    await product("PO Priceless");
    await product("PO Not For Sale", { header: { purchase_ok: false }, tab: { standard_price: 10 } });
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ lines: [{ product: "PO Priceless", qty: 1, unitPrice: 5 }] }, /^Which supplier is this purchase order for\? Nothing was changed\.$/],
      [{ supplierName: "PO Input Co", lines: [] }, /Which products should the purchase order include/],
      [{ supplierName: "PO Input Co", lines: [{ product: "PO Priceless", qty: 0, unitPrice: 5 }] }, /How many of PO Priceless should be ordered\?/],
      [{ supplierName: "PO Input Co", lines: [{ product: "PO Nothing Like This", qty: 1, unitPrice: 5 }] }, /No product named "PO Nothing Like This"/],
      [{ supplierName: "PO Input Co", lines: [{ product: "PO Priceless", qty: 1 }] }, /What is the unit price for "PO Priceless"\?/],
      [{ supplierName: "PO Input Co", lines: [{ product: "PO Not For Sale", qty: 1 }] }, /not marked as purchasable/],
      [{ supplierName: "PO Nobody Co", lines: [{ product: "PO Priceless", qty: 1, unitPrice: 5 }] }, /No supplier named "PO Nobody Co"/],
    ];
    for (const [args, expected] of cases) expect((await propose(args)).reply, JSON.stringify(args)).toMatch(expected);
    expect(await PurchaseOrder.countDocuments({ tenantId, "orderLines.name": { $in: ["PO Priceless", "PO Not For Sale"] } })).toBe(0);
  });

  it("never uses another workspace's supplier or product", async () => {
    const foreignSupplier = await Customer.create({ tenantId: otherTenant, createdBy: salesUserId, header: { name: "PO Foreign Supplier" } });
    await product("PO Foreign Only Item", { tab: { standard_price: 50 } }, otherTenant);
    await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "PO Home Supplier" } });
    expect((await propose({ supplierId: String(foreignSupplier._id), lines: [{ product: "x", qty: 1, unitPrice: 1 }] })).reply).toMatch(/couldn't find that supplier in your workspace/);
    expect((await propose({ supplierName: "PO Foreign Supplier", lines: [{ product: "x", qty: 1, unitPrice: 1 }] })).reply).toMatch(/No supplier named "PO Foreign Supplier"/);
    expect((await propose({ supplierName: "PO Home Supplier", lines: [{ product: "PO Foreign Only Item", qty: 1 }] })).reply).toMatch(/No product named "PO Foreign Only Item"/);
    expect(await PurchaseOrder.countDocuments({ partnerId: foreignSupplier._id })).toBe(0);
  });

  it("is Finance-gated at planning and at execution; cancel creates nothing; a double confirm creates one", async () => {
    const supplier = await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "PO Gate Co" } });
    await product("PO Gate Item", { tab: { standard_price: 300 } });
    const args = { supplierName: "PO Gate Co", lines: [{ product: "PO Gate Item", qty: 3 }] };
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_purchase_order", args }));
    await expect(ask("xyzzy purchase request", randomUUID())).rejects.toMatchObject({ code: "PERMISSION_DENIED" }); // sales role

    const revoked = (await propose(args)).conv;
    expect((await confirmPlan({ ...financeScope, role: "sales" }, revoked)).message).toMatch(/^Nothing was changed/);

    const cancelled = (await propose(args)).conv;
    expect((await ask("cancel plan", cancelled, asFinance))?.message).toBe("Plan cancelled. Nothing was changed.");
    expect(await PurchaseOrder.countDocuments({ tenantId, partnerId: supplier._id })).toBe(0);

    const conv = (await propose(args)).conv;
    const results = await Promise.allSettled([ask("confirm plan", conv, asFinance), ask("confirm plan", conv, asFinance)]);
    expect(results.filter((r) => r.status === "fulfilled" && /^Done/.test(r.value?.message || ""))).toHaveLength(1);
    expect(await PurchaseOrder.countDocuments({ tenantId, partnerId: supplier._id })).toBe(1);
    expect(await CrmAuditLog.countDocuments({ tenantId, record_type: "PurchaseOrder", new_value: /PO Gate Co/ })).toBe(1);
  });

  it("verifies only a draft PO in the user's own workspace, and stays out of the Command Center", async () => {
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const { COMMAND_ACTION_TYPES, isCommandAction } = await import("@/lib/ai/commandActions");
    const supplier = await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "PO Verify Co" } });
    const item = await product("PO Verify Item");
    const po = await PurchaseOrder.create({ tenantId, name: `PO/VERIFY/${randomUUID().slice(0, 6)}`, partnerId: supplier._id, createdBy: salesUserId, orderLines: [{ productId: item._id, name: "PO Verify Item", priceUnit: 1, priceSubtotal: 1 }] });
    const verify = WRITE_TOOLS.create_purchase_order.verify;
    expect(await verify(String(po._id), {}, tenantId)).toBe(true);
    expect(await verify(String(po._id), {}, otherTenant)).toBe(false);
    await PurchaseOrder.updateOne({ _id: po._id }, { $set: { status: "approved" } });
    expect(await verify(String(po._id), {}, tenantId)).toBe(false);
    expect(COMMAND_ACTION_TYPES).not.toContain("create_purchase_order");
    expect(isCommandAction("create_purchase_order")).toBe(false);
  });
});

describe("AI brain Phase 4 batch 3: pilot regressions", () => {
  const asFinance = { role: "finance", module: "finance" } as const;
  const product = (name: string, cost: number) => Product.create({ createdBy: salesUserId, tenantId, header: { name }, tab_general_information: { type: "consu", standard_price: cost } });
  beforeEach(() => { h.auth.mockResolvedValue({ user: { tenantId, id: salesUserId, role: "finance" } }); });

  it("finds a supplier by name even before any purchase order exists with them", async () => {
    await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "Brand New Supplier Pvt" } });
    const r: any = await runReadTool("supplier_lookup", { name: "Brand New Supplier" }, { tenantId, userId: salesUserId, role: "finance" });
    expect(r.rows).toEqual([expect.objectContaining({ name: "Brand New Supplier Pvt", purchaseOrders: 0, openPurchaseOrders: 0 })]);
  });

  it("resolves everyday product wording to exactly one product, and asks when it matches several", async () => {
    await Customer.create({ tenantId, createdBy: salesUserId, header: { name: "Wording Supplier" } });
    await product("Wording Hex Bolt M8", 12.5);
    await product("Wording Washer Small", 1);
    await product("Wording Washer Large", 2);
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_purchase_order", args: { supplierName: "Wording Supplier", lines: [{ product: "wording hex bolts m8", qty: 50 }] } }));
    expect((await ask("xyzzy purchase request", randomUUID(), asFinance))?.message).toContain("50 × Wording Hex Bolt M8 at ₹12.5 (product cost price) = ₹625");
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_purchase_order", args: { supplierName: "Wording Supplier", lines: [{ product: "wording washers", qty: 5 }] } }));
    expect((await ask("xyzzy purchase request", randomUUID(), asFinance))?.message).toMatch(/More than one product matches "wording washers": .*Wording Washer (Small|Large).*Which one\?/);
  });
});

describe("AI brain Phase 4 batch 4: receiving goods against purchase orders", () => {
  const invUserId = new mongoose.Types.ObjectId().toString();
  const asInventory = { role: "inventory", module: "inventory" as const, userId: invUserId };
  const product = (name: string, extra: Record<string, unknown> = {}, tenant = tenantId) =>
    Product.create({ createdBy: invUserId, tenantId: tenant, header: { name, ...(extra.header as object) }, tab_general_information: { type: "consu", ...(extra.tab as object) } });
  const propose = async (args: Record<string, unknown>, conv = randomUUID(), opts: Parameters<typeof ask>[2] = asInventory) => {
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_goods_receipt", args }));
    return { conv, reply: (await ask("xyzzy goods receipt request", conv, opts))?.message ?? "" };
  };
  beforeEach(async () => {
    h.auth.mockResolvedValue({ user: { tenantId, id: invUserId, role: "inventory" } });
  });

  it("plans a partial receipt, creates it once as QC pending through existing route, verifies and audits; stock and PO receivedQty unchanged", async () => {
    const supplier = await Customer.create({ tenantId, createdBy: invUserId, header: { name: "GR Supplier" } });
    const p1 = await product("GR Steel Bar", { tab: { standard_price: 500 } });
    const po = await PurchaseOrder.create({
      tenantId, name: "PO/2026/0010", partnerId: supplier._id, createdBy: invUserId, status: "approved",
      orderLines: [{ productId: p1._id, name: "GR Steel Bar", productQty: 10, priceUnit: 500, priceSubtotal: 5000, receivedQty: 0 }],
      totals: { amountUntaxed: 5000, amountTax: 900, amountTotal: 5900 },
    });

    const { conv, reply } = await propose({ purchaseOrder: "PO/2026/0010", lines: [{ product: "GR Steel Bar", qty: 4 }] });
    expect(reply).toContain('Record goods received against purchase order PO/2026/0010 from "GR Supplier": 4 × GR Steel Bar (ordered 10, received 0; 6 still to come after this). It is saved as "Goods received — QC pending". Stock and the PO\'s received quantities change only after a person passes QC, approves the GRN and posts it on the Receipts screen.');
    expect(await StockTransfer.countDocuments({ tenantId, "header.sourceDocument": po.name })).toBe(0);

    expect((await ask("confirm plan", conv, asInventory))?.message).toMatch(/^Done[\s\S]*done and verified/);
    expect((await ask("confirm plan", conv, asInventory))?.message).toMatch(/no plan waiting/);

    const transfer: any = await StockTransfer.findOne({ tenantId, "header.sourceDocument": po.name }).lean();
    expect(transfer).toMatchObject({
      status: "pending_approval",
      qcStatus: "pending",
      header: expect.objectContaining({ operationType: "incoming", sourceDocument: "PO/2026/0010" }),
    });
    expect(transfer.grnNumber).toBeFalsy();
    expect(transfer.operations_tab[0]).toMatchObject({ productId: p1._id, demand: 4, done: 4 });

    // CRITICAL: Stock ledger must NOT have any entries yet
    const stockEntries = await Stock.find({ tenantId, reference: transfer.header.name }).lean();
    expect(stockEntries).toHaveLength(0);

    // CRITICAL: PurchaseOrder receivedQty must NOT update yet (happens on post)
    const poAfter: any = await PurchaseOrder.findById(po._id).lean();
    expect(poAfter.orderLines[0].receivedQty).toBe(0);

    // Audit log written
    expect(await CrmAuditLog.countDocuments({ tenantId, record_type: "GoodsReceipt", record_id: transfer._id })).toBe(1);
  });

  it("supports receiveAll to receive all remaining pending items across lines", async () => {
    const supplier = await Customer.create({ tenantId, createdBy: invUserId, header: { name: "GR Supplier All" } });
    const p1 = await product("GR All Item 1");
    const p2 = await product("GR All Item 2");
    const po = await PurchaseOrder.create({
      tenantId, name: "PO/2026/0011", partnerId: supplier._id, createdBy: invUserId, status: "approved",
      orderLines: [
        { productId: p1._id, name: "GR All Item 1", productQty: 5, priceUnit: 100, priceSubtotal: 500, receivedQty: 2 },
        { productId: p2._id, name: "GR All Item 2", productQty: 8, priceUnit: 200, priceSubtotal: 1600, receivedQty: 0 },
      ],
      totals: { amountUntaxed: 2100, amountTax: 378, amountTotal: 2478 },
    });

    const { conv, reply } = await propose({ purchaseOrder: "PO/2026/0011", receiveAll: true });
    expect(reply).toContain("3 × GR All Item 1 (ordered 5, received 2; 0 still to come after this)");
    expect(reply).toContain("8 × GR All Item 2 (ordered 8, received 0; 0 still to come after this)");

    await ask("confirm plan", conv, asInventory);
    const transfer: any = await StockTransfer.findOne({ tenantId, "header.sourceDocument": po.name }).lean();
    expect(transfer.operations_tab).toHaveLength(2);
    expect(transfer.operations_tab.find((op: any) => String(op.productId) === String(p1._id))?.demand).toBe(3);
    expect(transfer.operations_tab.find((op: any) => String(op.productId) === String(p2._id))?.demand).toBe(8);
  });

  it("accounts for existing open receipts in QC flow and blocks over-receipts", async () => {
    const supplier = await Customer.create({ tenantId, createdBy: invUserId, header: { name: "GR Supplier Over" } });
    const p = await product("GR Limited Item");
    const po = await PurchaseOrder.create({
      tenantId, name: "PO/2026/0012", partnerId: supplier._id, createdBy: invUserId, status: "approved",
      orderLines: [{ productId: p._id, name: "GR Limited Item", productQty: 10, priceUnit: 100, priceSubtotal: 1000, receivedQty: 2 }],
      totals: { amountUntaxed: 1000, amountTax: 180, amountTotal: 1180 },
    });
    // Create an existing open transfer awaiting QC (3 units)
    await StockTransfer.create({
      tenantId, status: "pending_approval", qcStatus: "pending",
      header: { name: "WH/IN/99001", operationType: "incoming", sourceDocument: "PO/2026/0012", partnerId: supplier._id },
      operations_tab: [{ productId: p._id, demand: 3, done: 3 }],
    });

    // 10 ordered - 2 received - 3 awaiting QC = 5 remaining; 6 must fail
    const over = await propose({ purchaseOrder: "PO/2026/0012", lines: [{ product: "GR Limited Item", qty: 6 }] });
    expect(over.reply).toContain("Only 5 of GR Limited Item can still be received on PO/2026/0012 (ordered 10, received 2, awaiting QC 3). Over-receipts are not allowed.");

    // 5 must succeed
    const valid = await propose({ purchaseOrder: "PO/2026/0012", lines: [{ product: "GR Limited Item", qty: 5 }] });
    expect(valid.reply).toContain("5 × GR Limited Item (ordered 10, received 2, awaiting QC 3; 0 still to come after this)");
  });

  it("refuses unapproved POs, unknown POs, and unknown products", async () => {
    const supplier = await Customer.create({ tenantId, createdBy: invUserId, header: { name: "GR Supplier Reject" } });
    const p = await product("GR Reject Item");
    await PurchaseOrder.create({
      tenantId, name: "PO/2026/DRAFT", partnerId: supplier._id, createdBy: invUserId, status: "draft",
      orderLines: [{ productId: p._id, name: "GR Reject Item", productQty: 5, priceUnit: 10, priceSubtotal: 50, receivedQty: 0 }],
      totals: { amountUntaxed: 50, amountTax: 9, amountTotal: 59 },
    });
    await PurchaseOrder.create({
      tenantId, name: "PO/2026/APP", partnerId: supplier._id, createdBy: invUserId, status: "approved",
      orderLines: [{ productId: p._id, name: "GR Reject Item", productQty: 5, priceUnit: 10, priceSubtotal: 50, receivedQty: 0 }],
      totals: { amountUntaxed: 50, amountTax: 9, amountTotal: 59 },
    });

    expect((await propose({ purchaseOrder: "PO/2026/DRAFT", lines: [{ product: "GR Reject Item", qty: 1 }] })).reply).toMatch(/goods can only be received against an approved purchase order/);
    expect((await propose({ purchaseOrder: "PO/NONEXISTENT", lines: [{ product: "GR Reject Item", qty: 1 }] })).reply).toMatch(/No purchase order "PO\/NONEXISTENT" was found in your workspace/);
    expect((await propose({ lines: [{ product: "GR Reject Item", qty: 1 }] })).reply).toMatch(/Which purchase order.*are the goods being received against\?/);
    expect((await propose({ purchaseOrder: "PO/2026/APP", lines: [{ product: "Nonexistent Item", qty: 1 }] })).reply).toContain('"Nonexistent Item" is not on purchase order PO/2026/APP.');
    expect((await propose({ purchaseOrder: "PO/2026/APP", lines: [{ product: "GR Reject Item", qty: 0 }] })).reply).toContain("How many of GR Reject Item were received?");
  });

  it("re-checks remaining quantities at execution time so an intervening receipt halts confirmation", async () => {
    const supplier = await Customer.create({ tenantId, createdBy: invUserId, header: { name: "GR Race Supplier" } });
    const p = await product("GR Race Item");
    await PurchaseOrder.create({
      tenantId, name: "PO/2026/RACE", partnerId: supplier._id, createdBy: invUserId, status: "approved",
      orderLines: [{ productId: p._id, name: "GR Race Item", productQty: 5, priceUnit: 100, priceSubtotal: 500, receivedQty: 0 }],
      totals: { amountUntaxed: 500, amountTax: 90, amountTotal: 590 },
    });

    const { conv } = await propose({ purchaseOrder: "PO/2026/RACE", lines: [{ product: "GR Race Item", qty: 5 }] });

    await StockTransfer.create({
      tenantId, status: "pending_approval", qcStatus: "pending",
      header: { name: "WH/IN/RACE1", operationType: "incoming", sourceDocument: "PO/2026/RACE", partnerId: supplier._id },
      operations_tab: [{ productId: p._id, demand: 5, done: 5 }],
    });

    const res = await ask("confirm plan", conv, asInventory);
    expect(res?.message).toMatch(/Only 0 of GR Race Item can still be received on PO\/2026\/RACE/);
    expect(await StockTransfer.countDocuments({ tenantId, "header.sourceDocument": "PO/2026/RACE" })).toBe(1);
  });

  it("never receives goods against another workspace's purchase order", async () => {
    const foreignSupplier = await Customer.create({ tenantId: otherTenant, createdBy: invUserId, header: { name: "Foreign Supplier" } });
    const p = await product("GR Foreign Item", {}, otherTenant);
    await PurchaseOrder.create({
      tenantId: otherTenant, name: "PO/OTHER/0001", partnerId: foreignSupplier._id, createdBy: invUserId, status: "approved",
      orderLines: [{ productId: p._id, name: "GR Foreign Item", productQty: 10, priceUnit: 10, priceSubtotal: 100, receivedQty: 0 }],
      totals: { amountUntaxed: 100, amountTax: 18, amountTotal: 118 },
    });

    expect((await propose({ purchaseOrder: "PO/OTHER/0001", lines: [{ product: "GR Foreign Item", qty: 2 }] })).reply).toMatch(/No purchase order "PO\/OTHER\/0001" was found in your workspace/);
    expect(await StockTransfer.countDocuments({ "header.sourceDocument": "PO/OTHER/0001" })).toBe(0);
  });

  it("is inventory/admin role gated; sales role is refused", async () => {
    const supplier = await Customer.create({ tenantId, createdBy: invUserId, header: { name: "GR Role Supplier" } });
    const p = await product("GR Role Item");
    await PurchaseOrder.create({
      tenantId, name: "PO/2026/ROLE", partnerId: supplier._id, createdBy: invUserId, status: "approved",
      orderLines: [{ productId: p._id, name: "GR Role Item", productQty: 5, priceUnit: 10, priceSubtotal: 50, receivedQty: 0 }],
      totals: { amountUntaxed: 50, amountTax: 9, amountTotal: 59 },
    });

    const args = { purchaseOrder: "PO/2026/ROLE", lines: [{ product: "GR Role Item", qty: 2 }] };
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_goods_receipt", args }));
    // Sales role cannot plan inventory writes
    await expect(ask("xyzzy goods receipt request", randomUUID(), { role: "sales", module: "sales" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });

    // Cancel plan
    const { conv } = await propose(args);
    expect((await ask("cancel plan", conv, asInventory))?.message).toBe("Plan cancelled. Nothing was changed.");
    expect(await StockTransfer.countDocuments({ tenantId, "header.sourceDocument": "PO/2026/ROLE" })).toBe(0);
  });

  it("verifies only a QC-pending receipt in the workspace, and handles failed second operation safely", async () => {
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const { COMMAND_ACTION_TYPES, isCommandAction } = await import("@/lib/ai/commandActions");
    const { createGoodsReceiptViaRoute } = await import("@/lib/ai/brain/routeAdapter");

    const supplier = await Customer.create({ tenantId, createdBy: invUserId, header: { name: "GR Verify Supplier" } });
    const p = await product("GR Verify Item");
    const receipt = await StockTransfer.create({
      tenantId, status: "pending_approval", qcStatus: "pending",
      header: { name: "WH/IN/99002", operationType: "incoming", sourceDocument: "PO/2026/VERIFY", partnerId: supplier._id },
      operations_tab: [{ productId: p._id, demand: 1, done: 1 }],
    });

    const verify = WRITE_TOOLS.create_goods_receipt.verify;
    expect(await verify(String(receipt._id), {}, tenantId)).toBe(true);
    expect(await verify(String(receipt._id), {}, otherTenant)).toBe(false);

    // If status is still draft or already approved, verify must fail
    await StockTransfer.updateOne({ _id: receipt._id }, { $set: { status: "draft" } });
    expect(await verify(String(receipt._id), {}, tenantId)).toBe(false);

    // Stays out of Command Center
    expect(COMMAND_ACTION_TYPES).not.toContain("create_goods_receipt");
    expect(isCommandAction("create_goods_receipt")).toBe(false);

    // Safe handling when PATCH (second step) fails:
    const badBody = {
      header: { operationType: "incoming", partnerId: String(supplier._id), sourceDocument: "PO/2026/VERIFY", scheduledDate: new Date().toISOString() },
      operations_tab: [{ productId: p._id, demand: 1, done: 1 }],
      status: "posted",
    };
    await expect(createGoodsReceiptViaRoute(badBody, { tenantId })).rejects.toMatchObject({
      code: "BUSINESS_RULE",
      isUncertain: true,
      message: expect.stringMatching(/was created as a draft but could not be marked as goods received \(QC Pending\); please review receipt .* on the Receipts screen/),
    });
  });
});

describe("AI brain Phase 4 batch 5: stock adjustments", () => {
  const invUserId = new mongoose.Types.ObjectId().toString();
  const asInventory = { role: "inventory", module: "inventory" as const, userId: invUserId };
  const product = (name: string, extra: Record<string, unknown> = {}, tenant = tenantId) =>
    Product.create({ createdBy: invUserId, tenantId: tenant, header: { name, ...(extra.header as object) }, tab_general_information: { type: "consu", ...(extra.tab as object) }, ...(extra.allowNegativeStock !== undefined ? { allowNegativeStock: extra.allowNegativeStock } : {}) });
  const warehouse = (name: string, code: string, tenant = tenantId) =>
    Warehouse.create({ createdBy: invUserId, tenantId: tenant, name, warehouseCode: code, location: "Main Site" });
  const propose = async (args: Record<string, unknown>, conv = randomUUID(), opts: Parameters<typeof ask>[2] = asInventory) => {
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_stock_adjustment", args }));
    return { conv, reply: (await ask("xyzzy adjust stock request", conv, opts))?.message ?? "" };
  };
  beforeEach(() => { h.auth.mockResolvedValue({ user: { tenantId, id: invUserId, role: "inventory" } }); });

  it("plans a valid positive adjustment, shows all 6 preview fields, creates stock ledger entry on confirmation, and increases on-hand quantity", async () => {
    const p = await product("P5 Positive Widget");
    const wh = await warehouse("P5 Main Hub", "WH-P5-MAIN");
    await Stock.create({ tenantId, product: p._id, quantity: 10, type: "in", reference: "INIT", warehouse: wh.name });
    expect(await getOnHandQuantity(tenantId, String(p._id))).toBe(10);

    const { conv, reply } = await propose({
      product: "P5 Positive Widget",
      warehouse: "P5 Main Hub",
      quantity: 15,
      reason: "Physical count found 15 extra units in shelf B",
    });

    expect(reply).toContain("P5 Positive Widget");
    expect(reply).toContain("P5 Main Hub");
    expect(reply).toContain("Current tenant-wide stock 10");
    expect(reply).toContain("+15");
    expect(reply).toContain("Projected tenant-wide stock 25");
    expect(reply).toContain('Warehouse "P5 Main Hub" is recorded as the adjustment\'s tracking location, not independently stock-validated');
    expect(reply).toContain("Physical count found 15 extra units in shelf B");

    // Verify preview dictionary labels and warehouse note directly
    const { COMMAND_ACTIONS: actions } = await import("@/lib/ai/commandActions");
    const previewResult = await actions.create_stock_adjustment.buildPreview({
      product: "P5 Positive Widget",
      warehouse: "P5 Main Hub",
      quantity: 15,
      reason: "Physical count found 15 extra units in shelf B",
    }, tenantId);
    expect(previewResult.preview["Current tenant-wide stock"]).toBe(10);
    expect(previewResult.preview["Projected tenant-wide stock"]).toBe(25);
    expect(previewResult.preview.warehouseTrackingLocationNote).toMatch(/tracking location, not independently stock-validated/);

    expect(await getOnHandQuantity(tenantId, String(p._id))).toBe(10);

    const res = await ask("confirm plan", conv, asInventory);
    expect(res?.message).toContain("done and verified");

    expect(await getOnHandQuantity(tenantId, String(p._id))).toBe(25);
    const stockEntries = await Stock.find({ tenantId, product: p._id, type: "adjustment" }).lean();
    expect(stockEntries).toHaveLength(1);
    expect(stockEntries[0].quantity).toBe(15);
    expect(stockEntries[0].warehouse).toBe("P5 Main Hub");
    expect(stockEntries[0].notes).toBe("Physical count found 15 extra units in shelf B");
  });

  it("plans and executes a valid negative adjustment, decreasing on-hand quantity", async () => {
    const p = await product("P5 Negative Bolt");
    const wh = await warehouse("P5 West Yard", "WH-P5-WEST");
    await Stock.create({ tenantId, product: p._id, quantity: 20, type: "in", reference: "INIT", warehouse: wh.name });
    expect(await getOnHandQuantity(tenantId, String(p._id))).toBe(20);

    const { conv, reply } = await propose({
      productId: String(p._id),
      warehouseId: String(wh._id),
      quantity: -6,
      reason: "Damaged bolts written off after inspection",
    });

    expect(reply).toContain("20");
    expect(reply).toContain("-6");
    expect(reply).toContain("14");

    const res = await ask("confirm plan", conv, asInventory);
    expect(res?.message).toContain("done and verified");
    expect(await getOnHandQuantity(tenantId, String(p._id))).toBe(14);
  });

  it("rejects negative-stock adjustments when stock is insufficient and allowNegativeStock is false", async () => {
    const p = await product("P5 Guarded Item", { allowNegativeStock: false });
    const wh = await warehouse("P5 Secure Depot", "WH-P5-SEC");
    await Stock.create({ tenantId, product: p._id, quantity: 5, type: "in", reference: "INIT", warehouse: wh.name });

    const { reply } = await propose({
      product: "P5 Guarded Item",
      warehouse: "P5 Secure Depot",
      quantity: -10,
      reason: "Shrinkage write-off",
    });

    expect(reply).toContain('Insufficient stock for "P5 Guarded Item": on hand 5, this movement would result in -5.');
    expect(await getOnHandQuantity(tenantId, String(p._id))).toBe(5);
    expect(await Stock.countDocuments({ tenantId, product: p._id, type: "adjustment" })).toBe(0);
  });

  it("rejects missing or invalid product, warehouse, or non-finite/zero quantity", async () => {
    const wh = await warehouse("P5 Check WH", "WH-P5-CHK");
    const p = await product("P5 Check Item");

    expect((await propose({ warehouse: "P5 Check WH", quantity: 5, reason: "Audit" })).reply).toMatch(/Which product would you like to adjust stock for\?/);
    expect((await propose({ product: "Ghost Product", warehouse: "P5 Check WH", quantity: 5, reason: "Audit" })).reply).toMatch(/No product "Ghost Product" was found in your workspace/);
    expect((await propose({ product: "P5 Check Item", quantity: 5, reason: "Audit" })).reply).toMatch(/Which warehouse should the stock adjustment be applied to\?/);
    expect((await propose({ product: "P5 Check Item", warehouse: "Ghost WH", quantity: 5, reason: "Audit" })).reply).toMatch(/No warehouse "Ghost WH" was found in your workspace/);
    expect((await propose({ product: "P5 Check Item", warehouse: "P5 Check WH", quantity: 0, reason: "Audit" })).reply).toMatch(/What quantity would you like to adjust\?/);
  });

  it("rejects cross-tenant product or warehouse", async () => {
    const foreignProd = await product("P5 Foreign Prod", {}, otherTenant);
    const foreignWh = await warehouse("P5 Foreign WH", "WH-FOR", otherTenant);
    const localWh = await warehouse("P5 Local WH", "WH-LOC");
    const localProd = await product("P5 Local Prod");

    expect((await propose({ product: "P5 Foreign Prod", warehouse: "P5 Local WH", quantity: 5, reason: "Cross-tenant attempt" })).reply).toMatch(/No product "P5 Foreign Prod" was found in your workspace/);
    expect((await propose({ product: "P5 Local Prod", warehouse: "P5 Foreign WH", quantity: 5, reason: "Cross-tenant attempt" })).reply).toMatch(/No warehouse "P5 Foreign WH" was found in your workspace/);
    expect(await Stock.countDocuments({ tenantId: otherTenant, type: "adjustment" })).toBe(0);
    expect(await Stock.countDocuments({ tenantId, product: localProd._id, type: "adjustment" })).toBe(0);
  });

  it("rejects missing or meaningless reason", async () => {
    await product("P5 Reason Item");
    await warehouse("P5 Reason WH", "WH-RSN");

    expect((await propose({ product: "P5 Reason Item", warehouse: "P5 Reason WH", quantity: 5 })).reply).toMatch(/Please provide a reason for the stock adjustment/);
    expect((await propose({ product: "P5 Reason Item", warehouse: "P5 Reason WH", quantity: 5, reason: "no" })).reply).toMatch(/Please provide a reason for the stock adjustment/);
  });

  it("rejects users with insufficient permissions (e.g. sales role)", async () => {
    const permProd = await product("P5 Perm Item");
    await warehouse("P5 Perm WH", "WH-PRM");

    const args = { product: "P5 Perm Item", warehouse: "P5 Perm WH", quantity: 5, reason: "Physical audit" };
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_stock_adjustment", args }));
    await expect(ask("xyzzy stock adjustment request", randomUUID(), { role: "sales", module: "sales" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(await Stock.countDocuments({ tenantId, product: permProd._id, type: "adjustment" })).toBe(0);
  });

  it("supports user cancellation without changing stock ledger", async () => {
    const p = await product("P5 Cancel Item");
    const wh = await warehouse("P5 Cancel WH", "WH-CNC");
    await Stock.create({ tenantId, product: p._id, quantity: 12, type: "in", reference: "INIT", warehouse: wh.name });

    const { conv } = await propose({ product: "P5 Cancel Item", warehouse: "P5 Cancel WH", quantity: 4, reason: "Cancelled cycle count" });
    const cancelRes = await ask("cancel plan", conv, asInventory);
    expect(cancelRes?.message).toBe("Plan cancelled. Nothing was changed.");

    expect(await getOnHandQuantity(tenantId, String(p._id))).toBe(12);
    expect(await Stock.countDocuments({ tenantId, product: p._id, type: "adjustment" })).toBe(0);
  });

  it("prevents repeated confirmation using proposal idempotency locks", async () => {
    const p = await product("P5 Idemp Item");
    const wh = await warehouse("P5 Idemp WH", "WH-IDM");
    await Stock.create({ tenantId, product: p._id, quantity: 10, type: "in", reference: "INIT", warehouse: wh.name });

    const { conv } = await propose({ product: "P5 Idemp Item", warehouse: "P5 Idemp WH", quantity: 3, reason: "Single application test" });

    const firstRes = await ask("confirm plan", conv, asInventory);
    expect(firstRes?.message).toContain("done and verified");
    expect(await getOnHandQuantity(tenantId, String(p._id))).toBe(13);

    const secondRes = await ask("confirm plan", conv, asInventory);
    expect(secondRes?.message).toMatch(/There's no plan waiting for confirmation|already been executed/);
    expect(await getOnHandQuantity(tenantId, String(p._id))).toBe(13);
    expect(await Stock.countDocuments({ tenantId, product: p._id, type: "adjustment" })).toBe(1);
  });

  it("creates an audit log entry upon execution", async () => {
    const p = await product("P5 Audit Item");
    const wh = await warehouse("P5 Audit WH", "WH-ADT");
    await Stock.create({ tenantId, product: p._id, quantity: 8, type: "in", reference: "INIT", warehouse: wh.name });

    const { conv } = await propose({ product: "P5 Audit Item", warehouse: "P5 Audit WH", quantity: -2, reason: "Annual audit write-off" });
    await ask("confirm plan", conv, asInventory);

    const log = await CrmAuditLog.findOne({ tenantId, record_type: "StockAdjustment", new_value: { $regex: "Annual audit write-off" } }).lean();
    expect(log).not.toBeNull();
    expect(log?.action).toBe("created");
    expect(String(log?.user_id)).toBe(invUserId);
    expect(log?.new_value).toContain("P5 Audit Item");
    expect(log?.new_value).toContain("-2");
    expect(log?.new_value).toContain("P5 Audit WH");
    expect(log?.new_value).toContain("Annual audit write-off");
  });

  it("re-evaluates stock guards at execution time so an intervening stock deduction prevents execution", async () => {
    const p = await product("P5 Reval Item", { allowNegativeStock: false });
    const wh = await warehouse("P5 Reval WH", "WH-RVL");
    await Stock.create({ tenantId, product: p._id, quantity: 10, type: "in", reference: "INIT", warehouse: wh.name });

    const { conv } = await propose({ product: "P5 Reval Item", warehouse: "P5 Reval WH", quantity: -7, reason: "Intervening test" });

    await Stock.create({ tenantId, product: p._id, quantity: -5, type: "out", reference: "DELIVERY", warehouse: wh.name });
    expect(await getOnHandQuantity(tenantId, String(p._id))).toBe(5);

    const res = await ask("confirm plan", conv, asInventory);
    expect(res?.message).toContain('Insufficient stock for "P5 Reval Item": on hand 5, this movement would result in -2.');

    expect(await getOnHandQuantity(tenantId, String(p._id))).toBe(5);
    expect(await Stock.countDocuments({ tenantId, product: p._id, type: "adjustment" })).toBe(0);
  });

  it("verifies saved adjustment and resulting stock using authoritative ERP data and stays out of Command Center", async () => {
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const { COMMAND_ACTION_TYPES, isCommandAction } = await import("@/lib/ai/commandActions");

    const p = await product("P5 Verify Item");
    const wh = await warehouse("P5 Verify WH", "WH-VRF");
    const adj = await Stock.create({ tenantId, product: p._id, quantity: 5, type: "adjustment", reference: "ADJ-TEST", notes: "Audit verify", warehouse: wh.name });

    const verify = WRITE_TOOLS.create_stock_adjustment.verify;
    expect(await verify(String(adj._id), {}, tenantId)).toBe(true);
    expect(await verify(String(adj._id), {}, otherTenant)).toBe(false);

    await Stock.updateOne({ _id: adj._id }, { $set: { type: "in" } });
    expect(await verify(String(adj._id), {}, tenantId)).toBe(false);

    expect(COMMAND_ACTION_TYPES).not.toContain("create_stock_adjustment");
    expect(isCommandAction("create_stock_adjustment")).toBe(false);
  });

  it("ensures existing stock route without warehouse remains fully intact and rejects foreign product or warehouse", async () => {
    const { POST } = await import("@/app/api/inventory/stock/route");
    const p = await product("P5 Direct Product");
    await warehouse("P5 Direct Local WH", "WH-P5-DL");
    await warehouse("P5 Direct Foreign WH", "WH-P5-DF", otherTenant);
    const foreignProd = await product("P5 Direct Foreign Product", {}, otherTenant);

    // 1. Existing caller behavior (no warehouse in body, like app/inventory/stock/page.tsx)
    const req1 = new Request("http://internal/api/inventory/stock", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ productId: String(p._id), quantity: 10, type: "adjustment", reference: "Manual Count" }),
    });
    const res1 = await POST(req1);
    expect(res1.status).toBe(201);
    const data1: any = await res1.json();
    expect(data1.quantity).toBe(10);
    expect(data1.warehouse).toBeUndefined();

    // 2. Reject foreign warehouse
    const req2 = new Request("http://internal/api/inventory/stock", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ productId: String(p._id), quantity: 5, warehouse: "WH-P5-DF" }),
    });
    const res2 = await POST(req2);
    expect(res2.status).toBe(400);
    expect((await res2.json()).error).toMatch(/Warehouse "WH-P5-DF" was not found in your workspace/);

    // 3. Reject foreign product
    const req3 = new Request("http://internal/api/inventory/stock", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ productId: String(foreignProd._id), quantity: 5 }),
    });
    const res3 = await POST(req3);
    expect(res3.status).toBe(400);
    expect((await res3.json()).error).toMatch(/Product was not found in your workspace/);
  });

  it("documents that negative-stock guard calculates tenant-wide stock across warehouses", async () => {
    const p = await product("P5 Multi-WH Product", { allowNegativeStock: false });
    const whA = await warehouse("P5 WH Alpha", "WH-A");
    const whB = await warehouse("P5 WH Beta", "WH-B");

    // Stock of 10 exists in Warehouse B; Warehouse A has 0
    await Stock.create({ tenantId, product: p._id, quantity: 10, type: "in", reference: "INIT", warehouse: whB.name });
    expect(await getOnHandQuantity(tenantId, String(p._id))).toBe(10);

    // A negative adjustment of -4 for Warehouse A passes because tenant-wide stock is 10
    const { conv, reply } = await propose({
      product: "P5 Multi-WH Product",
      warehouse: "P5 WH Alpha",
      quantity: -4,
      reason: "Cycle count in WH Alpha",
    });
    expect(reply).toContain("Current tenant-wide stock 10"); // Current tenant stock
    expect(reply).toContain("-4"); // Adjustment
    expect(reply).toContain("Projected tenant-wide stock 6");  // Resulting tenant stock
    expect(reply).toContain('Warehouse "P5 WH Alpha" is recorded as the adjustment\'s tracking location, not independently stock-validated');

    const res = await ask("confirm plan", conv, asInventory);
    expect(res?.message).toContain("done and verified");
    expect(await getOnHandQuantity(tenantId, String(p._id))).toBe(6);
  });

  it("handles audit log failures gracefully without falsely reporting adjustment failure", async () => {
    const p = await product("P5 Audit Failure Item");
    const wh = await warehouse("P5 Audit Failure WH", "WH-AF");
    await Stock.create({ tenantId, product: p._id, quantity: 10, type: "in", reference: "INIT", warehouse: wh.name });

    const auditSpy = vi.spyOn(CrmAuditLog, "create").mockRejectedValueOnce(new Error("Audit DB transient network disconnect"));

    const { conv } = await propose({ product: "P5 Audit Failure Item", warehouse: "P5 Audit Failure WH", quantity: 5, reason: "Audit resilience test" });
    const res = await ask("confirm plan", conv, asInventory);

    // The adjustment succeeds and is verified in the stock ledger despite audit log write error
    expect(res?.message).toContain("done and verified");
    expect(await getOnHandQuantity(tenantId, String(p._id))).toBe(15);
    const stock = await Stock.findOne({ tenantId, product: p._id, type: "adjustment", notes: "Audit resilience test" });
    expect(stock).not.toBeNull();

    auditSpy.mockRestore();
  });
});

describe("AI brain Phase 5: Finance (account lookup, journal lookup, financial summary & draft journal entries)", () => {
  const financeUserId = new mongoose.Types.ObjectId().toString();
  const asFinance = { role: "finance", module: "finance", userId: financeUserId } as const;

  const account = (name: string, code: string, group: string, extra: Record<string, unknown> = {}, tenant = tenantId) => {
    const account_type = group === "asset" ? "asset_current" : group === "liability" ? "liability_current" : group === "income" ? "income" : group === "expense" ? "expense" : group;
    return Account.create({
      tenantId: tenant,
      name,
      accountName: name,
      code,
      accountCode: code,
      internal_group: group,
      account_type,
      isActive: true,
      status: "active",
      createdBy: financeUserId,
      ...extra,
    });
  };

  const propose = async (args: Record<string, unknown>, conv = randomUUID(), opts: Parameters<typeof ask>[2] = asFinance) => {
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_journal_entry", args }));
    return { conv, reply: (await ask("xyzzy create journal", conv, opts))?.message ?? "" };
  };

  beforeEach(() => {
    h.auth.mockResolvedValue({ user: { tenantId, id: financeUserId, role: "finance" } });
  });

  it("looks up accounts by name, code or category with real-time posted debit, credit, and net balance", async () => {
    const bank = await account("HDFC Bank Account", "1010", "asset");
    const revenue = await account("Consulting Revenue", "4010", "income");

    // Post a balanced journal entry directly to simulate prior accounting transactions
    await JournalEntry.create({
      tenantId,
      header: { name: "JV/P5/001", date: new Date(), ref: "Consulting fees received", journalType: "general" },
      lineIds: [
        { accountId: bank._id, debit: 15000, credit: 0, label: "Received into HDFC" },
        { accountId: revenue._id, debit: 0, credit: 15000, label: "Consulting income" },
      ],
      totals: { amountUntaxed: 15000, amountTax: 0, amountTotal: 15000 },
      status: "posted",
      voucherStatus: "posted",
      createdBy: financeUserId,
    });

    const scope = { tenantId, userId: financeUserId, role: "finance" };

    // Lookup bank by name
    const res1: any = await runReadTool("account_lookup", { name: "HDFC" }, scope);
    expect(res1.rows).toHaveLength(1);
    expect(res1.rows[0]).toMatchObject({
      code: "1010",
      name: "HDFC Bank Account",
      category: "asset",
      debit: 15000,
      credit: 0,
      balance: 15000, // Asset normal balance: Debit - Credit
    });

    // Lookup revenue by code
    const res2: any = await runReadTool("account_lookup", { name: "4010" }, scope);
    expect(res2.rows).toHaveLength(1);
    expect(res2.rows[0]).toMatchObject({
      code: "4010",
      name: "Consulting Revenue",
      category: "income",
      debit: 0,
      credit: 15000,
      balance: 15000, // Income normal balance: Credit - Debit
    });

    // Filter by category
    const res3: any = await runReadTool("account_lookup", { category: "asset" }, scope);
    expect(res3.rows.some((r: any) => r.code === "1010")).toBe(true);
    expect(res3.rows.every((r: any) => r.category === "asset")).toBe(true);
  });

  it("enforces tenant isolation on account_lookup (never returns another workspace's accounts or balances)", async () => {
    await account("Secret Foreign Account", "9999", "asset", {}, otherTenant);
    const scope = { tenantId, userId: financeUserId, role: "finance" };

    const res: any = await runReadTool("account_lookup", { name: "Secret Foreign" }, scope);
    expect(res.rows).toHaveLength(0);
  });

  it("queries journal entries via journal_lookup with filtering by status and reference", async () => {
    const cash = await account("Petty Cash", "1020", "asset");
    const exp = await account("Office Stationery", "5010", "expense");

    const je = await JournalEntry.create({
      tenantId,
      header: { name: "JV/P5/002", date: new Date(), ref: "Purchased paper and pens", journalType: "general" },
      lineIds: [
        { accountId: exp._id, debit: 1200, credit: 0, label: "Paper" },
        { accountId: cash._id, debit: 0, credit: 1200, label: "Paid cash" },
      ],
      totals: { amountUntaxed: 1200, amountTax: 0, amountTotal: 1200 },
      status: "draft",
      voucherStatus: "draft",
      createdBy: financeUserId,
    });

    const scope = { tenantId, userId: financeUserId, role: "finance" };
    const res: any = await runReadTool("journal_lookup", { entity: "journal_entry", name: "paper" }, scope);
    expect(res.rows).toEqual([expect.objectContaining({
      id: String(je._id),
      number: "JV/P5/002",
      status: "draft",
      total: 1200,
    })]);
  });

  it("computes overall posted ledger totals and health via financial_summary", async () => {
    const scope = { tenantId, userId: financeUserId, role: "finance" };
    const res: any = await runReadTool("financial_summary", {}, scope);
    expect(res.rows).toHaveLength(1);
    const summary = res.rows[0];
    expect(summary.balanced).toBe(true);
    expect(typeof summary.debitTotal).toBe("number");
    expect(typeof summary.creditTotal).toBe("number");
    expect(summary.debitTotal).toBe(summary.creditTotal);
  });

  it("plans a balanced draft journal entry, displays preview, and creates draft on confirmation with audit log", async () => {
    const bank = await account("ICICI Operating Account", "1030", "asset");
    const rent = await account("Office Rent Expense", "5020", "expense");

    const { conv, reply } = await propose({
      narration: "Office rent for November",
      journalType: "general",
      lines: [
        { account: "Office Rent Expense", debit: 25000, credit: 0, label: "Nov Rent" },
        { account: "ICICI Operating Account", debit: 0, credit: 25000, label: "NEFT Payment" },
      ],
    });

    expect(reply).toContain("Office rent for November");
    expect(reply).toContain("Dr ₹25,000");
    expect(reply).toContain("Cr ₹25,000");
    expect(reply).toContain("Balanced (Total Dr ₹25,000 = Total Cr ₹25,000)");
    expect(reply).toContain("nothing is posted to the ledger until posted in Finance");

    // Nothing created prior to explicit user confirmation
    expect(await JournalEntry.countDocuments({ tenantId, "header.ref": "Office rent for November" })).toBe(0);

    // Confirm plan
    const done = await ask("confirm plan", conv, asFinance);
    expect(done?.message).toMatch(/^Done[\s\S]*done and verified/);

    // Verify persisted journal entry
    const je: any = await JournalEntry.findOne({ tenantId, "header.ref": "Office rent for November" }).lean();
    expect(je).not.toBeNull();
    expect(je.status).toBe("draft");
    expect(je.voucherStatus).toBe("draft");
    expect(je.totals.amountTotal).toBe(25000);
    expect(je.lineIds).toHaveLength(2);
    expect(String(je.lineIds[0].accountId)).toBe(String(rent._id));
    expect(String(je.lineIds[1].accountId)).toBe(String(bank._id));

    // Verify audit log
    const audit = await CrmAuditLog.findOne({ tenantId, record_type: "JournalEntry", record_id: je._id });
    expect(audit).not.toBeNull();
    expect(audit?.action).toBe("created");
  });

  it("rejects an unbalanced journal entry at precheck with explicit difference", async () => {
    await account("Rent Account", "5090", "expense");
    await account("Cash Account", "1090", "asset");

    const { reply } = await propose({
      narration: "Unbalanced rent",
      lines: [
        { account: "Rent Account", debit: 5000, credit: 0 },
        { account: "Cash Account", debit: 0, credit: 4000 },
      ],
    });

    expect(reply).toContain("The journal entry is unbalanced: total debits (₹5000.00) must equal total credits (₹4000.00). Difference is ₹1000.00");
    expect(await JournalEntry.countDocuments({ tenantId, "header.ref": "Unbalanced rent" })).toBe(0);
  });

  it("rejects single line or negative amounts at precheck", async () => {
    await account("Any Account", "1999", "asset");

    const { reply: r1 } = await propose({
      narration: "Single line",
      lines: [{ account: "Any Account", debit: 100 }],
    });
    expect(r1).toContain("A journal entry requires at least two lines");

    const { reply: r2 } = await propose({
      narration: "Negative amount",
      lines: [
        { account: "Any Account", debit: -500, credit: 0 },
        { account: "Any Account", debit: 0, credit: -500 },
      ],
    });
    expect(r2).toContain("Debit and credit amounts cannot be negative");
  });

  it("rejects unknown accounts or foreign tenant accounts", async () => {
    await account("Foreign Account", "8888", "asset", {}, otherTenant);
    const local = await account("Local Account", "1111", "asset");

    const { reply } = await propose({
      narration: "Foreign account test",
      lines: [
        { account: "Local Account", debit: 1000, credit: 0 },
        { account: "Foreign Account", debit: 0, credit: 1000 },
      ],
    });

    // Foreign account is not found in tenant workspace
    expect(reply).toMatch(/No ledger named "Foreign Account" found/i);
    expect(await JournalEntry.countDocuments({ tenantId, "header.ref": "Foreign account test" })).toBe(0);
  });

  it("enforces role gating (sales or inventory roles cannot use financial tools)", async () => {
    const scopeSales = { tenantId, userId: salesUserId, role: "sales" };
    await expect(runReadTool("account_lookup", { name: "Any" }, scopeSales)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(runReadTool("financial_summary", {}, scopeSales)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });

    h.callModel.mockResolvedValueOnce(modelCalls({
      name: "create_journal_entry",
      args: {
        narration: "Unauthorized write attempt",
        lines: [
          { account: "A", debit: 100, credit: 0 },
          { account: "B", debit: 0, credit: 100 },
        ],
      },
    }));
    await expect(ask("xyzzy journal request", randomUUID(), { role: "sales", module: "sales" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("cancels cleanly on user cancellation without modifying journal ledger", async () => {
    await account("Cancel Dr", "1071", "asset");
    await account("Cancel Cr", "1072", "liability");

    const { conv } = await propose({
      narration: "Will be cancelled",
      lines: [
        { account: "Cancel Dr", debit: 3000, credit: 0 },
        { account: "Cancel Cr", debit: 0, credit: 3000 },
      ],
    });

    const res = await ask("cancel plan", conv, asFinance);
    expect(res?.message).toContain("Plan cancelled");
    expect(await JournalEntry.countDocuments({ tenantId, "header.ref": "Will be cancelled" })).toBe(0);
  });

  it("blocks repeated confirmation with idempotency lock", async () => {
    await account("Double Dr", "1081", "asset");
    await account("Double Cr", "1082", "liability");

    const { conv } = await propose({
      narration: "Idempotency test entry",
      lines: [
        { account: "Double Dr", debit: 4500, credit: 0 },
        { account: "Double Cr", debit: 0, credit: 4500 },
      ],
    });

    const res1 = await ask("confirm plan", conv, asFinance);
    expect(res1?.message).toMatch(/done and verified/);

    const res2 = await ask("confirm plan", conv, asFinance);
    expect(res2?.message).toMatch(/no plan waiting|expired/i);
    expect(await JournalEntry.countDocuments({ tenantId, "header.ref": "Idempotency test entry" })).toBe(1);
  });

  it("rejects inactive accounts resolved by ObjectId or name/code and creates no journal entry", async () => {
    const activeBank = await account("Active Bank Ledger", "1041", "asset");
    const inactiveRentByName = await account("Old Discontinued Rent", "5041", "expense", { isActive: false });
    const inactiveByStatus = await account("Retired Equipment Account", "1042", "asset", { status: "inactive" });
    const activeCash = await account("Active Petty Cash", "1043", "asset");

    // 1. Inactive account resolved by name
    const { reply: r1 } = await propose({
      narration: "Attempt with inactive name",
      lines: [
        { account: "Old Discontinued Rent", debit: 5000, credit: 0 },
        { account: "Active Bank Ledger", debit: 0, credit: 5000 },
      ],
    });
    expect(r1).toMatch(/Ledger "Old Discontinued Rent" is inactive/i);
    expect(await JournalEntry.countDocuments({ tenantId, "header.ref": "Attempt with inactive name" })).toBe(0);

    // 2. Inactive account resolved by code
    const { reply: r2 } = await propose({
      narration: "Attempt with inactive code",
      lines: [
        { account: "5041", debit: 5000, credit: 0 },
        { account: "1041", debit: 0, credit: 5000 },
      ],
    });
    expect(r2).toMatch(/Ledger "Old Discontinued Rent" is inactive/i);
    expect(await JournalEntry.countDocuments({ tenantId, "header.ref": "Attempt with inactive code" })).toBe(0);

    // 3. Inactive account resolved by ObjectId
    const { reply: r3 } = await propose({
      narration: "Attempt with inactive ObjectId",
      lines: [
        { accountId: String(inactiveByStatus._id), debit: 12000, credit: 0 },
        { accountId: String(activeBank._id), debit: 0, credit: 12000 },
      ],
    });
    expect(r3).toMatch(/Ledger "Retired Equipment Account" is inactive/i);
    expect(await JournalEntry.countDocuments({ tenantId, "header.ref": "Attempt with inactive ObjectId" })).toBe(0);

    // 4. Active accounts continue working normally and create draft journal entry
    const { conv, reply: r4 } = await propose({
      narration: "Valid entry with active accounts",
      lines: [
        { account: "Active Bank Ledger", debit: 2000, credit: 0 },
        { account: "Active Petty Cash", debit: 0, credit: 2000 },
      ],
    });
    expect(r4).toContain("Valid entry with active accounts");
    expect(r4).toContain("Dr ₹2,000");
    expect(r4).toContain("Cr ₹2,000");

    const confirmed = await ask("confirm plan", conv, asFinance);
    expect(confirmed?.message).toMatch(/done and verified/);
    expect(await JournalEntry.countDocuments({ tenantId, "header.ref": "Valid entry with active accounts" })).toBe(1);
  });
});

describe("AI brain Phase 6: HR (employee lookup, department lookup, attendance and leave reads)", () => {
  const hrUserId = new mongoose.Types.ObjectId().toString();
  const asHr = { role: "hr", module: "hr", userId: hrUserId } as const;

  const department = (name: string, code: string, extra: Record<string, unknown> = {}, tenant = tenantId) =>
    Department.create({
      tenantId: tenant,
      name,
      code,
      description: `${name} Department`,
      costCenter: `CC-${code}`,
      isActive: true,
      createdBy: hrUserId,
      ...extra,
    });

  const employee = (firstName: string, lastName: string, code: string, extra: Record<string, unknown> = {}, tenant = tenantId) =>
    Employee.create({
      tenantId: tenant,
      employeeCode: code,
      firstName,
      lastName,
      email: `${firstName.toLowerCase()}.${lastName.toLowerCase()}@aupulens.test`,
      phone: `98765${Math.floor(10000 + Math.random() * 90000)}`,
      designation: "Software Engineer",
      dateOfJoining: new Date("2024-01-15"),
      employmentType: "full-time",
      lifecycleStatus: "active",
      status: "active",
      leaveBalance: { casual: 8, sick: 7, earned: 15, unpaid: 0 },
      createdBy: hrUserId,
      ...extra,
    });

  beforeEach(() => {
    h.auth.mockResolvedValue({ user: { tenantId, id: hrUserId, role: "hr" } });
  });

  it("looks up employees by name, code or designation via hr_lookup", async () => {
    const devDept = await department("Engineering", "ENG");
    const e1 = await employee("Vikram", "Sharma", "EMP001", { departmentId: devDept._id, designation: "Lead Architect" });
    const e2 = await employee("Pooja", "Patel", "EMP002", { departmentId: devDept._id, designation: "QA Engineer", lifecycleStatus: "onboarding" });

    // 1. Search by name
    const resByName = await runReadTool("hr_lookup", { entity: "employee", name: "Vikram" }, { tenantId, userId: hrUserId, role: "hr" });
    expect("rows" in resByName && resByName.rows.length).toBe(1);
    expect((resByName as any).rows[0].code).toBe("EMP001");
    expect((resByName as any).rows[0].designation).toBe("Lead Architect");

    // 2. Filter by status (lifecycleStatus enum)
    const resByStatus = await runReadTool("hr_lookup", { entity: "employee", status: "onboarding" }, { tenantId, userId: hrUserId, role: "hr" });
    expect("rows" in resByStatus && resByStatus.rows.length).toBe(1);
    expect((resByStatus as any).rows[0].code).toBe("EMP002");
    expect((resByStatus as any).rows[0].status).toBe("onboarding");

    // 3. Count employees
    const countRes = await runReadTool("hr_lookup", { entity: "employee", operation: "count" }, { tenantId, userId: hrUserId, role: "hr" });
    expect("total" in countRes && countRes.total).toBeGreaterThanOrEqual(2);
  });

  it("looks up departments with code, description and cost center via hr_lookup", async () => {
    await department("Human Resources", "HR", { costCenter: "CC-HR-01" });
    await department("Finance & Accounts", "FIN", { costCenter: "CC-FIN-01" });

    const res = await runReadTool("hr_lookup", { entity: "department", name: "Human" }, { tenantId, userId: hrUserId, role: "hr" });
    expect("rows" in res && res.rows.length).toBe(1);
    expect((res as any).rows[0].name).toBe("Human Resources");
    expect((res as any).rows[0].code).toBe("HR");
    expect((res as any).rows[0].costCenter).toBe("CC-HR-01");
  });

  it("looks up attendance records and sums hours worked via hr_lookup", async () => {
    const emp = await employee("Rahul", "Verma", "EMP003");
    const d1 = new Date("2026-10-28T09:00:00Z");
    const d2 = new Date("2026-10-29T09:00:00Z");

    await Attendance.create([
      { tenantId, employeeId: emp._id, date: d1, hoursWorked: 8.5, overtime: 0.5, status: "present", isLocked: false },
      { tenantId, employeeId: emp._id, date: d2, hoursWorked: 7.5, overtime: 0, status: "present", isLocked: false },
    ]);

    // Query attendance linked to employee
    const res = await runReadTool("hr_lookup", { entity: "attendance", linkedTo: { field: "employeeId", id: String(emp._id) } }, { tenantId, userId: hrUserId, role: "hr" });
    expect("rows" in res && res.rows.length).toBe(2);

    // Sum hours worked
    const sumRes = await runReadTool("hr_lookup", { entity: "attendance", operation: "sum", linkedTo: { field: "employeeId", id: String(emp._id) } }, { tenantId, userId: hrUserId, role: "hr" });
    expect("sum" in sumRes && sumRes.sum).toBe(16);
  });

  it("looks up leave requests with status filtering and totals leave days via hr_lookup", async () => {
    const emp = await employee("Sneha", "Gupta", "EMP004");

    await LeaveRequest.create([
      { tenantId, employeeId: emp._id, leaveType: "casual", startDate: new Date("2026-11-01"), endDate: new Date("2026-11-03"), totalDays: 3, reason: "Family event", status: "pending" },
      { tenantId, employeeId: emp._id, leaveType: "sick", startDate: new Date("2026-10-15"), endDate: new Date("2026-10-16"), totalDays: 2, reason: "Viral fever", status: "approved" },
    ]);

    // 1. Filter pending leave requests
    const pendingRes = await runReadTool("hr_lookup", { entity: "leave_request", status: "pending" }, { tenantId, userId: hrUserId, role: "hr" });
    expect("rows" in pendingRes && pendingRes.rows.length).toBe(1);
    expect((pendingRes as any).rows[0].reason).toBe("Family event");
    expect((pendingRes as any).rows[0].totalDays).toBe(3);

    // 2. Sum pending leave days
    const sumDays = await runReadTool("hr_lookup", { entity: "leave_request", operation: "sum", status: "pending" }, { tenantId, userId: hrUserId, role: "hr" });
    expect("sum" in sumDays && sumDays.sum).toBe(3);
  });

  it("finds employees with resolved department and manager via employee_lookup", async () => {
    const salesDept = await department("Sales Operations", "SLS");
    const mgr = await employee("Anil", "Kapoor", "MGR001", { designation: "VP Sales", departmentId: salesDept._id });
    const emp = await employee("Rohan", "Mehra", "EMP005", { designation: "Account Executive", departmentId: salesDept._id, reportingManagerId: mgr._id });

    // 1. Search by name query
    const res = await runReadTool("employee_lookup", { query: "Rohan" }, { tenantId, userId: hrUserId, role: "hr" });
    expect("rows" in res && res.rows.length).toBe(1);
    const row = (res as any).rows[0];
    expect(row.code).toBe("EMP005");
    expect(row.name).toBe("Rohan Mehra");
    expect(row.department).toBe("Sales Operations");
    expect(row.reportingManager).toBe("Anil Kapoor");
    expect(row.leaveBalance.casual).toBe(8);

    // 2. Filter by department
    const resDept = await runReadTool("employee_lookup", { department: "SLS" }, { tenantId, userId: hrUserId, role: "hr" });
    expect("rows" in resDept && resDept.rows.length).toBe(2);
  });

  it("reports real-time workforce metrics via hr_summary", async () => {
    const summaryRes = await runReadTool("hr_summary", {}, { tenantId, userId: hrUserId, role: "hr" });
    expect("rows" in summaryRes && summaryRes.rows.length).toBe(1);
    const summary = (summaryRes as any).rows[0];
    expect(summary.id).toBe("hr_summary");
    expect(typeof summary.totalEmployees).toBe("number");
    expect(typeof summary.activeEmployees).toBe("number");
    expect(typeof summary.activeDepartments).toBe("number");
    expect(typeof summary.pendingLeaveRequests).toBe("number");
  });

  it("enforces tenant isolation across all HR reads (never exposes foreign workspace records)", async () => {
    const foreignDept = await department("Foreign Secret Dept", "FSD", {}, otherTenant);
    const foreignEmp = await employee("Foreign", "Spy", "ESP007", { departmentId: foreignDept._id }, otherTenant);
    await LeaveRequest.create({ tenantId: otherTenant, employeeId: foreignEmp._id, leaveType: "casual", startDate: new Date(), endDate: new Date(), totalDays: 5, reason: "Foreign leave", status: "pending" });

    // 1. hr_lookup does not expose foreign employee
    const resEmp = await runReadTool("hr_lookup", { entity: "employee", name: "Foreign" }, { tenantId, userId: hrUserId, role: "hr" });
    expect("rows" in resEmp && resEmp.rows.length).toBe(0);

    // 2. employee_lookup does not expose foreign employee
    const resLookup = await runReadTool("employee_lookup", { query: "ESP007" }, { tenantId, userId: hrUserId, role: "hr" });
    expect("rows" in resLookup && resLookup.rows.length).toBe(0);

    // 3. hr_summary does not count foreign records
    const resSum = await runReadTool("hr_summary", {}, { tenantId, userId: hrUserId, role: "hr" });
    const localTotal = await Employee.countDocuments({ tenantId });
    expect((resSum as any).rows[0].totalEmployees).toBe(localTotal);
  });

  it("enforces role gating (sales and inventory roles cannot access HR read tools)", async () => {
    const salesScope = { tenantId, userId: salesUserId, role: "sales" };
    await expect(runReadTool("hr_lookup", { entity: "employee" }, salesScope)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(runReadTool("employee_lookup", { query: "Any" }, salesScope)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(runReadTool("hr_summary", {}, salesScope)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("lets HR users reach the Brain from the HR chat only while it is on", async () => {
    h.callModel.mockResolvedValueOnce(modelText("Found 5 active employees in Engineering."));
    const res = await ask("Show Engineering headcount", randomUUID(), asHr);
    expect(res?.message).toBe("Found 5 active employees in Engineering.");
  });

  const propose = async (args: Record<string, unknown>, conv = randomUUID(), opts: Parameters<typeof ask>[2] = asHr) => {
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_leave_request", args }));
    return { conv, reply: (await ask("xyzzy create leave request", conv, opts))?.message ?? "" };
  };

  it("plans a valid leave request, shows preview fields, preserves pending status on confirmation, and keeps leave balance un-deducted", async () => {
    const emp = await employee("Arjun", "Reddy", "EMP-HR-101", {
      leaveBalance: { casual: 8, sick: 5, earned: 12, unpaid: 0 },
    });

    const { conv, reply } = await propose({
      employee: "EMP-HR-101",
      leaveType: "casual",
      startDate: "2026-11-10",
      endDate: "2026-11-12",
      reason: "Attending sister's wedding in Jaipur",
    });

    expect(reply).toContain("Arjun Reddy");
    expect(reply).toContain("EMP-HR-101");
    expect(reply).toContain("casual");
    expect(reply).toContain("pending");
    expect(reply).toContain("Attending sister's wedding in Jaipur");

    // Verify preview dictionary directly
    const { COMMAND_ACTIONS: actions } = await import("@/lib/ai/commandActions");
    const previewResult = await actions.create_leave_request.buildPreview({
      employee: "EMP-HR-101",
      leaveType: "casual",
      startDate: "2026-11-10",
      endDate: "2026-11-12",
      reason: "Attending sister's wedding in Jaipur",
    }, tenantId);

    expect(previewResult.preview["Employee"]).toBe("Arjun Reddy (EMP-HR-101)");
    expect(previewResult.preview["Leave Type"]).toBe("casual");
    expect(previewResult.preview["Start Date"]).toBe("2026-11-10");
    expect(previewResult.preview["End Date"]).toBe("2026-11-12");
    expect(previewResult.preview["Duration (Days)"]).toBe(3);
    expect(previewResult.preview["Available Balance"]).toBe("8 day(s)");
    expect(previewResult.preview["Projected Remaining (if approved)"]).toBe("5 day(s)");
    expect(previewResult.preview["Reason"]).toBe("Attending sister's wedding in Jaipur");
    expect(previewResult.preview["Status"]).toBe("pending");
    expect(previewResult.preview["Approval Notice"]).toMatch(/must be approved by an HR manager on the Leave screen before leave balance is deducted/);

    // Verify sensitive fields (salary, bank details) are NOT exposed in preview
    expect((previewResult.preview as any).salary).toBeUndefined();
    expect((previewResult.preview as any).bankDetails).toBeUndefined();

    // Confirm plan execution
    const res = await ask("confirm plan", conv, asHr);
    expect(res?.message).toContain("done and verified");

    // Verify LeaveRequest record in DB
    const leaves = await LeaveRequest.find({ tenantId, employeeId: emp._id }).lean();
    expect(leaves).toHaveLength(1);
    const leave = leaves[0];
    expect(leave.status).toBe("pending");
    expect(leave.totalDays).toBe(3);
    expect(leave.leaveType).toBe("casual");
    expect(leave.reason).toBe("Attending sister's wedding in Jaipur");

    // CRITICAL: Employee leave balance must remain UN-DEDUCTED (deductions only happen on human approval)
    const empInDb = await Employee.findById(emp._id).lean();
    expect((empInDb as any).leaveBalance.casual).toBe(8);

    // Verify audit log
    const audit = await CrmAuditLog.findOne({ tenantId, record_id: leave._id }).lean();
    expect(audit).toBeTruthy();
    expect(audit?.action).toBe("created");
    expect(audit?.record_type).toBe("LeaveRequest");
    expect(audit?.new_value).toContain("EMP-HR-101");
  });

  it("handles single-day leave requests where endDate is omitted", async () => {
    const emp = await employee("Meera", "Nair", "EMP-HR-102", {
      leaveBalance: { casual: 5, sick: 5, earned: 10, unpaid: 0 },
    });

    const { conv, reply } = await propose({
      employee: "EMP-HR-102",
      leaveType: "sick",
      startDate: "2026-11-20",
      reason: "Doctor consultation and health checkup",
    });

    expect(reply).toContain("1 day(s)");
    expect(reply).toContain("Doctor consultation");

    const res = await ask("confirm plan", conv, asHr);
    expect(res?.message).toContain("done and verified");

    const leave = await LeaveRequest.findOne({ tenantId, employeeId: emp._id }).lean();
    expect(leave?.totalDays).toBe(1);
    expect(leave?.status).toBe("pending");
  });

  it("permits unpaid leave even when available balance is 0", async () => {
    const emp = await employee("Karan", "Johar", "EMP-HR-103", {
      leaveBalance: { casual: 0, sick: 0, earned: 0, unpaid: 0 },
    });

    const { conv, reply } = await propose({
      employee: "EMP-HR-103",
      leaveType: "unpaid",
      startDate: "2026-12-01",
      endDate: "2026-12-05",
      reason: "Personal sabbatical travel",
    });

    expect(reply).toContain("5 day(s)");
    expect(reply).toContain("unpaid");

    const res = await ask("confirm plan", conv, asHr);
    expect(res?.message).toContain("done and verified");

    const leave = await LeaveRequest.findOne({ tenantId, employeeId: emp._id }).lean();
    expect(leave?.totalDays).toBe(5);
    expect(leave?.leaveType).toBe("unpaid");
    expect(leave?.status).toBe("pending");
  });

  it("rejects leave request when requested duration exceeds available balance", async () => {
    const emp = await employee("Sunita", "Rao", "EMP-HR-104", {
      leaveBalance: { casual: 2, sick: 1, earned: 5, unpaid: 0 },
    });

    const { reply } = await propose({
      employee: "EMP-HR-104",
      leaveType: "casual",
      startDate: "2026-11-01",
      endDate: "2026-11-05", // 5 days requested, only 2 available
      reason: "Extended family vacation",
    });

    expect(reply).toContain("Insufficient casual leave balance for Sunita Rao. Available: 2 day(s), Requested: 5 day(s).");
    expect(await LeaveRequest.countDocuments({ tenantId, employeeId: emp._id })).toBe(0);
  });

  it("rejects invalid date orders where end date is earlier than start date", async () => {
    await employee("Tarun", "Verma", "EMP-HR-105");

    const { reply } = await propose({
      employee: "EMP-HR-105",
      leaveType: "casual",
      startDate: "2026-11-10",
      endDate: "2026-11-08",
      reason: "Invalid date travel",
    });

    expect(reply).toContain("End date (2026-11-08) cannot be earlier than start date (2026-11-10).");
  });

  it("rejects missing employee, missing leave type, or missing/too short reason", async () => {
    await employee("Deepak", "Kumar", "EMP-HR-106");

    expect((await propose({ leaveType: "casual", startDate: "2026-11-10", reason: "Valid reason" })).reply).toMatch(/Which employee is this leave request for\?/);
    expect((await propose({ employee: "EMP-HR-106", startDate: "2026-11-10", reason: "Valid reason" })).reply).toMatch(/What type of leave is requested\?/);
    expect((await propose({ employee: "EMP-HR-106", leaveType: "sabbatical", startDate: "2026-11-10", reason: "Valid reason" })).reply).toMatch(/Invalid leave type/);
    expect((await propose({ employee: "EMP-HR-106", leaveType: "casual", startDate: "2026-11-10" })).reply).toMatch(/Please provide a reason or note/);
    expect((await propose({ employee: "EMP-HR-106", leaveType: "casual", startDate: "2026-11-10", reason: "no" })).reply).toMatch(/Please provide a reason or note/);
  });

  it("rejects leave requests for inactive or exited employees", async () => {
    await employee("Former", "Colleague", "EMP-EXIT-01", { lifecycleStatus: "exited" });
    await employee("Inactive", "Colleague", "EMP-INACT-01", { status: "inactive" });

    const resExited = await propose({
      employee: "EMP-EXIT-01",
      leaveType: "casual",
      startDate: "2026-11-10",
      reason: "Trying to take leave after exit",
    });
    expect(resExited.reply).toContain("is inactive or exited.");

    const resInactive = await propose({
      employee: "EMP-INACT-01",
      leaveType: "casual",
      startDate: "2026-11-10",
      reason: "Trying to take leave while inactive",
    });
    expect(resInactive.reply).toContain("is inactive or exited.");
  });

  it("enforces tenant isolation (rejects leave requests targeting foreign employees)", async () => {
    const foreignEmp = await employee("Foreign", "Worker", "EMP-FOREIGN-01", {}, otherTenant);

    const { reply } = await propose({
      employee: "EMP-FOREIGN-01",
      leaveType: "casual",
      startDate: "2026-11-10",
      reason: "Cross-tenant leave attempt",
    });

    expect(reply).toContain('No employee matching "EMP-FOREIGN-01" was found in your workspace.');
    expect(await LeaveRequest.countDocuments({ employeeId: foreignEmp._id })).toBe(0);
  });

  it("enforces role gating (unauthorized roles cannot execute create_leave_request)", async () => {
    const emp = await employee("Protected", "Employee", "EMP-HR-107");

    h.auth.mockResolvedValue({ user: { tenantId, id: salesUserId, role: "sales" } });
    const args = {
      employee: "EMP-HR-107",
      leaveType: "casual",
      startDate: "2026-11-10",
      reason: "Unauthorized role attempt",
    };
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_leave_request", args }));
    await expect(ask("xyzzy create leave request", randomUUID(), { role: "sales", module: "sales", userId: salesUserId })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(await LeaveRequest.countDocuments({ tenantId, employeeId: emp._id })).toBe(0);
  });

  it("cancels proposals cleanly without creating records", async () => {
    const emp = await employee("Cancel", "Test", "EMP-HR-108");

    const { conv } = await propose({
      employee: "EMP-HR-108",
      leaveType: "casual",
      startDate: "2026-11-10",
      reason: "Will cancel this request",
    });

    const cancelRes = await ask("cancel plan", conv, asHr);
    expect(cancelRes?.message).toBe("Plan cancelled. Nothing was changed.");
    expect(await LeaveRequest.countDocuments({ tenantId, employeeId: emp._id })).toBe(0);
  });

  it("prevents repeated confirmation using proposal idempotency locks", async () => {
    const emp = await employee("Idemp", "Worker", "EMP-HR-IDEMP", {
      leaveBalance: { casual: 10, sick: 5, earned: 5, unpaid: 0 },
    });

    const { conv } = await propose({
      employee: "EMP-HR-IDEMP",
      leaveType: "casual",
      startDate: "2026-11-25",
      endDate: "2026-11-26",
      reason: "Idempotency test leave",
    });

    const firstRes = await ask("confirm plan", conv, asHr);
    expect(firstRes?.message).toContain("done and verified");
    expect(await LeaveRequest.countDocuments({ tenantId, employeeId: emp._id })).toBe(1);

    const secondRes = await ask("confirm plan", conv, asHr);
    expect(secondRes?.message).toMatch(/There's no plan waiting for confirmation|already been executed/);
    expect(await LeaveRequest.countDocuments({ tenantId, employeeId: emp._id })).toBe(1);
  });

  it("stays out of Command Center and verifies created leave request in pending state", async () => {
    const { COMMAND_ACTION_TYPES, isCommandAction } = await import("@/lib/ai/commandActions");
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");

    expect(COMMAND_ACTION_TYPES).not.toContain("create_leave_request");
    expect(isCommandAction("create_leave_request")).toBe(false);

    const emp = await employee("Verify", "Check", "EMP-HR-109");
    const leave = await LeaveRequest.create({
      tenantId,
      employeeId: emp._id,
      leaveType: "casual",
      startDate: new Date("2026-11-01"),
      endDate: new Date("2026-11-02"),
      totalDays: 2,
      reason: "Verification check",
      status: "pending",
    });

    const verify = WRITE_TOOLS.create_leave_request.verify;
    expect(await verify(String(leave._id), {}, tenantId)).toBe(true);
    expect(await verify(String(leave._id), {}, otherTenant)).toBe(false);

    // If leave is approved, verification of a freshly created pending leave would not match
    leave.status = "approved";
    await leave.save();
    expect(await verify(String(leave._id), {}, tenantId)).toBe(false);
  });
});

describe("AI brain Phase 6: Projects read capabilities", () => {
  const projectUserId = new mongoose.Types.ObjectId().toString();
  const asProject = { role: "project", module: "projects", userId: projectUserId } as const;

  const project = (name: string, extra: Record<string, unknown> = {}, tenant = tenantId) =>
    Project.create({
      tenantId: tenant,
      name,
      description: `Description for ${name}`,
      status: "active",
      priority: "Medium",
      progress: 40,
      ownerId: projectUserId,
      dueDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      createdBy: projectUserId,
      ...extra,
    });

  beforeEach(() => {
    h.auth.mockResolvedValue({ user: { tenantId, id: projectUserId, role: "project" } });
  });

  it("looks up projects by name or description with status, progress, and priority via project_lookup", async () => {
    await project("ERP Modernization", { status: "active", progress: 65, priority: "High" });
    await project("Mobile App Redesign", { status: "planning", progress: 10, priority: "Medium" });

    const scope = { tenantId, userId: projectUserId, role: "project" };

    // 1. Search by name
    const resName = await runReadTool("project_lookup", { entity: "project", name: "ERP" }, scope);
    expect("rows" in resName && resName.rows.length).toBe(1);
    expect((resName as any).rows[0].name).toBe("ERP Modernization");
    expect((resName as any).rows[0].progress).toBe(65);
    expect((resName as any).rows[0].priority).toBe("High");
    expect((resName as any).rows[0].status).toBe("active");

    // 2. Filter by status
    const resStatus = await runReadTool("project_lookup", { entity: "project", status: "planning" }, scope);
    expect("rows" in resStatus && resStatus.rows.length).toBe(1);
    expect((resStatus as any).rows[0].name).toBe("Mobile App Redesign");

    // 3. Sum progress
    const sumRes = await runReadTool("project_lookup", { entity: "project", operation: "sum" }, scope);
    expect("sum" in sumRes && sumRes.sum).toBe(75);
  });

  it("computes portfolio overview and overdue count via project_summary", async () => {
    const pastDate = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000); // 5 days ago
    const futureDate = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000);

    const initialTotal = await Project.countDocuments({ tenantId });

    await project("P1 Active Overdue", { status: "active", progress: 50, dueDate: pastDate });
    await project("P2 Planning On Time", { status: "planning", progress: 20, dueDate: futureDate });
    await project("P3 Completed", { status: "completed", progress: 100, dueDate: pastDate });
    await project("P4 On Hold", { status: "on_hold", progress: 30, dueDate: futureDate });
    await project("P5 Cancelled", { status: "cancelled", progress: 0, dueDate: pastDate });
    await project("P6 Active No Due Date", { status: "active", progress: 60, dueDate: undefined });

    const scope = { tenantId, userId: projectUserId, role: "project" };
    const summaryRes = await runReadTool("project_summary", {}, scope);
    expect("rows" in summaryRes && summaryRes.rows.length).toBe(1);

    const s = (summaryRes as any).rows[0];
    expect(s.id).toBe("project_summary");
    expect(s.totalProjects).toBe(initialTotal + 6);
    expect(s.activeProjects).toBeGreaterThanOrEqual(2);
    expect(s.planningProjects).toBeGreaterThanOrEqual(1);
    expect(s.onHoldProjects).toBe(1);
    expect(s.completedProjects).toBe(1);
    expect(s.cancelledProjects).toBe(1);
    // Overdue only counts active/planning/on-hold with an actual past due date (P3 and P5 excluded, P6 has no due date)
    expect(s.overdueProjects).toBe(1);
    expect(typeof s.averageProgress).toBe("number");
  });

  it("enforces tenant isolation (never returns or counts foreign workspace projects)", async () => {
    await project("Local Safe Project", { progress: 80 });
    await project("Foreign Secret Initiative", { progress: 90 }, otherTenant);

    const scope = { tenantId, userId: projectUserId, role: "project" };

    // 1. Lookup hides foreign project
    const resLookup = await runReadTool("project_lookup", { entity: "project", name: "Foreign" }, scope);
    expect("rows" in resLookup && resLookup.rows.length).toBe(0);

    // 2. Summary does not count foreign project
    const summaryRes = await runReadTool("project_summary", {}, scope);
    const expectedLocal = await Project.countDocuments({ tenantId });
    expect((summaryRes as any).rows[0].totalProjects).toBe(expectedLocal);
  });

  it("enforces role gating (non-project roles without admin cannot access project tools)", async () => {
    const salesScope = { tenantId, userId: salesUserId, role: "sales" };
    const hrScope = { tenantId, userId: salesUserId, role: "hr" };

    await expect(runReadTool("project_lookup", { entity: "project" }, salesScope)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(runReadTool("project_summary", {}, hrScope)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("lets Project users reach the Brain from the Projects chat only while it is on", async () => {
    h.callModel.mockResolvedValueOnce(modelText("Found 4 active capital projects with 62% average progress."));
    const res = await ask("Show project progress summary", randomUUID(), asProject);
    expect(res?.message).toBe("Found 4 active capital projects with 62% average progress.");
  });
});

describe("AI brain Phase 6: Projects write capabilities", () => {
  const pmUserId = new mongoose.Types.ObjectId().toString();
  const memberUserId = new mongoose.Types.ObjectId().toString();
  const otherUserId = new mongoose.Types.ObjectId().toString();

  const asManager = { role: "project", module: "projects", userId: pmUserId } as const;
  const asMember = { role: "project", module: "projects", userId: memberUserId } as const;
  const asAdmin = { role: "admin", module: "projects", userId: pmUserId } as const;

  const project = (name: string, extra: Record<string, unknown> = {}, tenant = tenantId) =>
    Project.create({
      tenantId: tenant,
      name,
      description: `Description for ${name}`,
      status: "planning",
      priority: "Medium",
      progress: 0,
      ownerId: pmUserId,
      members: [memberUserId],
      dueDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      createdBy: pmUserId,
      ...extra,
    });

  beforeEach(async () => {
    h.auth.mockResolvedValue({ user: { tenantId, id: pmUserId, role: "project", userRole: "project-manager" } });
    await User.deleteMany({ _id: { $in: [pmUserId, memberUserId, otherUserId] } });
    await User.create([
      { _id: pmUserId, tenantId, name: "Project Manager", email: "pm@brain.test", phone: "9876500010", role: "project", userRole: "project-manager", password: "hashed_dummy_password" },
      { _id: memberUserId, tenantId, name: "Team Member", email: "member@brain.test", phone: "9876500011", role: "project", userRole: "project-member", password: "hashed_dummy_password" },
      { _id: otherUserId, tenantId, name: "Other Member", email: "other@brain.test", phone: "9876500012", role: "project", userRole: "project-member", password: "hashed_dummy_password" },
    ]);
  });

  const proposeCreate = async (args: Record<string, unknown>, opts: { role?: string; module?: "projects"; userId?: string } = asManager) => {
    const conv = randomUUID();
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_project", args }));
    const plan = await ask("Create a project", conv, opts);
    return { conv, plan, reply: plan?.message || "" };
  };

  const proposeUpdate = async (args: Record<string, unknown>, opts: { role?: string; module?: "projects"; userId?: string } = asManager) => {
    const conv = randomUUID();
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "update_project", args }));
    const plan = await ask("Update project", conv, opts);
    return { conv, plan, reply: plan?.message || "" };
  };

  it("proposes project creation with preview, asks confirmation, and creates on confirm", async () => {
    const { conv, plan } = await proposeCreate({
      name: "Cloud Migration Initiative",
      description: "Migrate legacy servers to AWS and configure autoscaling",
      status: "active",
      priority: "High",
      progress: 15,
      startDate: "2026-11-01",
      dueDate: "2026-12-15",
      owner: "pm@brain.test",
      members: ["member@brain.test"],
    });

    expect(plan?.message).toContain('Create project "Cloud Migration Initiative" with status "active", priority "High", and initial progress 15%');
    expect(plan?.actions?.map((a) => a.value)).toEqual(["confirm plan", "cancel plan"]);

    // Nothing created in DB before confirmation
    expect(await Project.countDocuments({ tenantId, name: "Cloud Migration Initiative" })).toBe(0);

    // Confirm plan
    const done = await ask("confirm", conv, asManager);
    expect(done?.message).toMatch(/^Done\. All 1 step/i);

    // Verify DB record
    const created: any = await Project.findOne({ tenantId, name: "Cloud Migration Initiative" }).lean();
    expect(created).toBeTruthy();
    expect(created.name).toBe("Cloud Migration Initiative");
    expect(created.status).toBe("active");
    expect(created.priority).toBe("High");
    expect(created.progress).toBe(15);
    expect(String(created.ownerId)).toBe(pmUserId);
    expect(created.members.map(String)).toContain(memberUserId);

    // Verify audit log
    const audit = await CrmAuditLog.findOne({ tenantId, record_id: created._id, record_type: "Project", action: "created" }).lean();
    expect(audit).toBeTruthy();
    expect((audit as any)?.new_value).toContain("Cloud Migration Initiative");
  });

  it("proposes project updates with diff preview and applies changes on confirm", async () => {
    const existing = await project("Data Warehouse V2", { status: "planning", progress: 0, priority: "Medium" });

    const { conv, plan } = await proposeUpdate({
      project: "Data Warehouse V2",
      status: "active",
      progress: 35,
      priority: "High",
      dueDate: "2026-12-31",
    });

    expect(plan?.message).toContain('Update project "Data Warehouse V2"');
    expect(plan?.message).toContain("Status: planning → active");
    expect(plan?.message).toContain("Progress: 0% → 35%");
    expect(plan?.message).toContain("Priority: Medium → High");

    // DB remains untouched before confirmation
    const beforeConfirm: any = await Project.findById(existing._id).lean();
    expect(beforeConfirm.status).toBe("planning");
    expect(beforeConfirm.progress).toBe(0);

    // Confirm update
    const done = await ask("confirm", conv, asManager);
    expect(done?.message).toMatch(/^Done\. All 1 step/i);

    const afterConfirm: any = await Project.findById(existing._id).lean();
    expect(afterConfirm.status).toBe("active");
    expect(afterConfirm.progress).toBe(35);
    expect(afterConfirm.priority).toBe("High");

    // Audit log written
    const audit = await CrmAuditLog.findOne({ tenantId, record_id: existing._id, record_type: "Project", action: "updated" }).lean();
    expect(audit).toBeTruthy();
  });

  it("automatically advances progress to 100% when marked completed without explicit progress", async () => {
    const existing = await project("Q4 Compliance Audit", { status: "active", progress: 75 });

    const { conv } = await proposeUpdate({
      project: "Q4 Compliance Audit",
      status: "completed",
    });

    const done = await ask("confirm", conv, asManager);
    expect(done?.message).toMatch(/^Done\. All 1 step/i);

    const updated: any = await Project.findById(existing._id).lean();
    expect(updated.status).toBe("completed");
    expect(updated.progress).toBe(100);
  });

  it("warns about duplicate project name in proposal preview", async () => {
    await project("Mobile Banking App");

    const { reply } = await proposeCreate({
      name: "Mobile Banking App",
      status: "planning",
    });

    expect(reply).toContain('A project named "Mobile Banking App" already exists in your workspace');
  });

  it("rejects project creation when name is missing or shorter than 2 characters", async () => {
    const res = await proposeCreate({ name: " " });
    expect(res.reply).toContain("Please provide a valid project name (at least 2 characters).");

    const resShort = await proposeCreate({ name: "X" });
    expect(resShort.reply).toContain("Please provide a valid project name (at least 2 characters).");
  });

  it("rejects update when no changes are specified", async () => {
    await project("Static Project");
    const res = await proposeUpdate({ project: "Static Project" });
    expect(res.reply).toContain("What changes would you like to make to the project?");
  });

  it("rejects invalid date order (due date earlier than start date)", async () => {
    const res = await proposeCreate({
      name: "Time Travel Project",
      startDate: "2026-11-20",
      dueDate: "2026-11-10",
    });
    expect(res.reply).toContain("Due date (2026-11-10) cannot be earlier than start date (2026-11-20).");
  });

  it("enforces role gating: project-member cannot create projects", async () => {
    h.auth.mockResolvedValue({ user: { tenantId, id: memberUserId, role: "project", userRole: "project-member" } });

    const { reply } = await proposeCreate({ name: "Member Project" }, asMember);
        expect(reply).toContain("Project members cannot create new projects");
    expect(await Project.countDocuments({ tenantId, name: "Member Project" })).toBe(0);
  });

  it("enforces role gating: project-member cannot update projects they are not assigned to", async () => {
    // Project where memberUserId is neither owner nor member
    const unassigned = await project("Secret Board Project", {
      ownerId: pmUserId,
      members: [otherUserId],
    });

    h.auth.mockResolvedValue({ user: { tenantId, id: memberUserId, role: "project", userRole: "project-member" } });

    const { reply } = await proposeUpdate({
      project: "Secret Board Project",
      progress: 50,
    }, asMember);

        expect(reply).toContain("As a project member, you can only update projects you are assigned to as an owner or member");

    const unchanged: any = await Project.findById(unassigned._id).lean();
    expect(unchanged.progress).toBe(0);
  });

  it("allows project-member to update projects where they are assigned members", async () => {
    const assigned = await project("Assigned Sprint Work", {
      ownerId: pmUserId,
      members: [memberUserId],
      progress: 20,
    });

    h.auth.mockResolvedValue({ user: { tenantId, id: memberUserId, role: "project", userRole: "project-member" } });

    const { conv } = await proposeUpdate({
      project: "Assigned Sprint Work",
      progress: 60,
    }, asMember);

    const done = await ask("confirm", conv, asMember);
    expect(done?.message).toMatch(/^Done\. All 1 step/i);

    const updated: any = await Project.findById(assigned._id).lean();
    expect(updated.progress).toBe(60);
  });

  it("enforces field-level restrictions: non-owner project-member cannot transfer ownership", async () => {
    const assigned = await project("Field Restrict Project 1", {
      ownerId: pmUserId,
      members: [memberUserId],
    });

    h.auth.mockResolvedValue({ user: { tenantId, id: memberUserId, role: "project", userRole: "project-member" } });

    const { reply } = await proposeUpdate({
      project: "Field Restrict Project 1",
      owner: "other@brain.test",
    }, asMember);

        expect(reply).toContain("Project members cannot transfer project ownership");

    const unchanged: any = await Project.findById(assigned._id).lean();
    expect(String(unchanged.ownerId)).toBe(pmUserId);
  });

  it("enforces field-level restrictions: non-owner project-member cannot modify members", async () => {
    const assigned = await project("Field Restrict Project 2", {
      ownerId: pmUserId,
      members: [memberUserId],
    });

    h.auth.mockResolvedValue({ user: { tenantId, id: memberUserId, role: "project", userRole: "project-member" } });

    const { reply } = await proposeUpdate({
      project: "Field Restrict Project 2",
      members: ["other@brain.test"],
    }, asMember);

        expect(reply).toContain("Project members cannot modify project team membership");

    const unchanged: any = await Project.findById(assigned._id).lean();
    expect(unchanged.members.map((m: any) => String(m))).toEqual([memberUserId]);
  });

  it("enforces field-level restrictions: non-owner project-member cannot rename project", async () => {
    const assigned = await project("Field Restrict Project 3", {
      ownerId: pmUserId,
      members: [memberUserId],
    });

    h.auth.mockResolvedValue({ user: { tenantId, id: memberUserId, role: "project", userRole: "project-member" } });

    const { reply } = await proposeUpdate({
      project: "Field Restrict Project 3",
      newName: "Hijacked Project Name",
    }, asMember);

        expect(reply).toContain("Project members cannot rename projects");

    const unchanged: any = await Project.findById(assigned._id).lean();
    expect(unchanged.name).toBe("Field Restrict Project 3");
  });

  it("enforces field-level restrictions: non-owner project-member cannot cancel project", async () => {
    const assigned = await project("Field Restrict Project 4", {
      ownerId: pmUserId,
      members: [memberUserId],
      status: "active",
    });

    h.auth.mockResolvedValue({ user: { tenantId, id: memberUserId, role: "project", userRole: "project-member" } });

    const { reply } = await proposeUpdate({
      project: "Field Restrict Project 4",
      status: "cancelled",
    }, asMember);

        expect(reply).toContain("Project members cannot cancel projects");

    const unchanged: any = await Project.findById(assigned._id).lean();
    expect(unchanged.status).toBe("active");
  });

  it("allows project-manager or project owner to modify ownership, members, name and cancel", async () => {
    const managed = await project("Manager Controlled Project", {
      ownerId: pmUserId,
      members: [memberUserId],
      status: "active",
    });

    h.auth.mockResolvedValue({ user: { tenantId, id: pmUserId, role: "project", userRole: "project-manager" } });

    const { conv } = await proposeUpdate({
      project: "Manager Controlled Project",
      newName: "Manager Renamed Project",
      status: "cancelled",
      owner: "other@brain.test",
    }, asManager);

    const done = await ask("confirm", conv, asManager);
    expect(done?.message).toMatch(/^Done\. All 1 step/i);

    const updated: any = await Project.findById(managed._id).lean();
    expect(updated.name).toBe("Manager Renamed Project");
    expect(updated.status).toBe("cancelled");
    expect(String(updated.ownerId)).toBe(otherUserId);
  });

  it("allows project-member to update allowed fields (description, dates, priority, status completed)", async () => {
    const assigned = await project("Field Restrict Allowed", {
      ownerId: pmUserId,
      members: [memberUserId],
      status: "active",
      priority: "Low",
      progress: 50,
    });

    h.auth.mockResolvedValue({ user: { tenantId, id: memberUserId, role: "project", userRole: "project-member" } });

    const { conv } = await proposeUpdate({
      project: "Field Restrict Allowed",
      description: "Updated member deliverables and sprint progress",
      priority: "High",
      status: "completed",
    }, asMember);

    const done = await ask("confirm", conv, asMember);
    expect(done?.message).toMatch(/^Done\. All 1 step/i);

    const updated: any = await Project.findById(assigned._id).lean();
    expect(updated.description).toBe("Updated member deliverables and sprint progress");
    expect(updated.priority).toBe("High");
    expect(updated.status).toBe("completed");
    expect(updated.progress).toBe(100); // Auto 100% on completed
  });

  it("enforces tenant isolation (cannot target foreign workspace projects for update)", async () => {
    const foreign = await project("Foreign Confidential", { progress: 10 }, otherTenant);

    const { reply } = await proposeUpdate({
      project: "Foreign Confidential",
      progress: 99,
    });

    expect(reply).toContain('No project matching "Foreign Confidential" was found in your workspace.');
    const unchanged: any = await Project.findById(foreign._id).lean();
    expect(unchanged.progress).toBe(10);
  });

  it("cancels proposals cleanly without creating or updating records", async () => {
    const { conv } = await proposeCreate({ name: "Abandoned Project" });
    const cancelRes = await ask("cancel plan", conv, asManager);
    expect(cancelRes?.message).toBe("Plan cancelled. Nothing was changed.");
    expect(await Project.countDocuments({ tenantId, name: "Abandoned Project" })).toBe(0);
  });

  it("prevents repeated confirmation using proposal idempotency locks", async () => {
    const { conv } = await proposeCreate({ name: "Idempotency Project" });
    const first = await ask("confirm plan", conv, asManager);
    expect(first?.message).toMatch(/^Done\. All 1 step/i);
    expect(await Project.countDocuments({ tenantId, name: "Idempotency Project" })).toBe(1);

    const second = await ask("confirm plan", conv, asManager);
    expect(second?.message).toMatch(/There's no plan waiting for confirmation|already been executed/);
    expect(await Project.countDocuments({ tenantId, name: "Idempotency Project" })).toBe(1);
  });

  it("verifies write tools via verify() helper", async () => {
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const p = await project("Verify Target", { status: "active" });

    // Valid local project
    expect(await WRITE_TOOLS.create_project.verify(String(p._id), {}, tenantId)).toBe(true);
    expect(await WRITE_TOOLS.update_project.verify(String(p._id), {}, tenantId)).toBe(true);

    // Foreign tenant project fails verification
    expect(await WRITE_TOOLS.create_project.verify(String(p._id), {}, otherTenant)).toBe(false);
    expect(await WRITE_TOOLS.update_project.verify(String(p._id), {}, otherTenant)).toBe(false);

    // Non-existent id fails verification
    expect(await WRITE_TOOLS.create_project.verify(new mongoose.Types.ObjectId().toString(), {}, tenantId)).toBe(false);
    expect(await WRITE_TOOLS.update_project.verify(new mongoose.Types.ObjectId().toString(), {}, tenantId)).toBe(false);
  });
});

describe("AI brain Phase 6: Manufacturing read capabilities", () => {
  const prodMgrUserId = new mongoose.Types.ObjectId().toString();
  const prodStaffUserId = new mongoose.Types.ObjectId().toString();

  const asProductionMgr = { role: "manufacturing", module: "manufacturing" as const, userId: prodMgrUserId };
  const asProductionStaff = { role: "manufacturing", module: "manufacturing" as const, userId: prodStaffUserId };

  let finishedLens: any;
  let rawPoly: any;
  let rawCoating: any;
  let sampleBom: any;
  let activeMo: any;
  let forecastMo: any;
  let finishedMo: any;
  let qcMo: any;
  let reworkMo: any;
  let foreignMo: any;

  beforeEach(async () => {
    h.auth.mockResolvedValue({ user: { tenantId, id: prodMgrUserId, role: "manufacturing", userRole: "production-manager" } });
    await User.deleteMany({ _id: { $in: [prodMgrUserId, prodStaffUserId] } });
    await ManufacturingOrder.deleteMany({ tenantId: { $in: [tenantId, otherTenant] } });
    await BillOfMaterial.deleteMany({ tenantId: { $in: [tenantId, otherTenant] } });
    await ItemBOM.deleteMany({ tenantId: { $in: [tenantId, otherTenant] } });
    await Item.deleteMany({ tenantId: { $in: [tenantId, otherTenant] } });
    await Product.deleteMany({ tenantId: { $in: [tenantId, otherTenant] } });
    await Stock.deleteMany({ tenantId: { $in: [tenantId, otherTenant] } });
    await User.create([
      { _id: prodMgrUserId, tenantId, name: "Production Head", email: "prod.head@brain.test", phone: "9876500030", role: "manufacturing", userRole: "production-manager", password: "hashed_dummy_password" },
      { _id: prodStaffUserId, tenantId, name: "Line Operator", email: "prod.staff@brain.test", phone: "9876500031", role: "manufacturing", userRole: "production-staff", password: "hashed_dummy_password" },
    ]);

    // Create Products
    finishedLens = await Product.create({
      tenantId,
      createdBy: prodMgrUserId,
      header: { name: "Precision Polycarbonate Lens", sale_ok: true, purchase_ok: false, can_be_expensed: false },
      tab_general_information: { type: "consu", default_code: "LENS-POLY-01", unit: "Pairs", list_price: 2500, standard_price: 1200 },
      allowNegativeStock: false,
    });
    rawPoly = await Product.create({
      tenantId,
      createdBy: prodMgrUserId,
      header: { name: "Optical Grade Monomer", sale_ok: false, purchase_ok: true, can_be_expensed: true },
      tab_general_information: { type: "consu", default_code: "RAW-MONO-10", unit: "Kg", list_price: 0, standard_price: 300 },
      allowNegativeStock: false,
    });
    rawCoating = await Product.create({
      tenantId,
      createdBy: prodMgrUserId,
      header: { name: "Anti-Reflective Hydrophobic Coating", sale_ok: false, purchase_ok: true, can_be_expensed: true },
      tab_general_information: { type: "consu", default_code: "RAW-COAT-05", unit: "Liters", list_price: 0, standard_price: 800 },
      allowNegativeStock: false,
    });

    // Create Stocks for components
    await Stock.create([
      { tenantId, product: rawPoly._id, quantity: 150, type: "in", reference: "INIT" },
      { tenantId, product: rawCoating._id, quantity: 10, type: "in", reference: "INIT" },
    ]);

    // Create BOM
    sampleBom = await BillOfMaterial.create({
      tenantId,
      header: {
        productId: finishedLens._id,
        bomType: "mrp",
        quantity: 1,
        reference: "BOM/POLY/2026/01",
      },
      components_tab: [
        { productId: rawPoly._id, quantity: 2 },
        { productId: rawCoating._id, quantity: 1 },
      ],
      miscellaneous: {
        flexibleConsumption: "allowed",
        manufLeadTime: 3,
        batchSize: 10,
      },
      active: true,
    });

    // Create Manufacturing Orders
    activeMo = await ManufacturingOrder.create({
      tenantId,
      header: {
        name: "WH/MO/2026/001",
        productId: finishedLens._id,
        quantity: 50,
        bomId: sampleBom._id,
        scheduledDate: new Date("2026-11-20"),
        responsibleId: prodMgrUserId,
      },
      components_tab: [
        { productId: rawPoly._id, toConsume: 100, consumed: 40 },
        { productId: rawCoating._id, toConsume: 50, consumed: 10 },
      ],
      miscellaneous: {
        source: "SO-2026-901",
        notes: "High priority optical export batch",
        projectId: "PROJECT-OPT-01",
      },
      status: "approved",
      productionStatus: "in_production",
      materialReservation: { isFullyReserved: false },
      reworkCount: 1,
    });

    forecastMo = await ManufacturingOrder.create({
      tenantId,
      header: {
        name: "WH/MO/2026/002",
        productId: finishedLens._id,
        quantity: 100,
        scheduledDate: new Date("2026-12-05"),
      },
      status: "draft",
      productionStatus: "demand_forecast",
    });

    finishedMo = await ManufacturingOrder.create({
      tenantId,
      header: {
        name: "WH/MO/2026/003",
        productId: finishedLens._id,
        quantity: 80,
      },
      status: "closed",
      productionStatus: "finished",
      finishedAt: new Date(),
    });

    qcMo = await ManufacturingOrder.create({
      tenantId,
      header: {
        name: "WH/MO/2026/004",
        productId: finishedLens._id,
        quantity: 25,
      },
      status: "approved",
      productionStatus: "qc_pending",
      qcDetails: { result: "passed", defectRate: 2 },
    });

    reworkMo = await ManufacturingOrder.create({
      tenantId,
      header: {
        name: "WH/MO/2026/005",
        productId: finishedLens._id,
        quantity: 15,
      },
      status: "approved",
      productionStatus: "rework",
      reworkCount: 2,
    });

    foreignMo = await ManufacturingOrder.create({
      tenantId: otherTenant,
      header: {
        name: "WH/MO/FOREIGN/999",
        productId: finishedLens._id,
        quantity: 500,
      },
      productionStatus: "in_production",
    });
  });

  const mScope = { tenantId, userId: prodMgrUserId, role: "manufacturing" };

  it("looks up production orders with name search and status filter via manufacturing_lookup", async () => {
    const res: any = await runReadTool("manufacturing_lookup", {
      entity: "production_order",
      name: "WH/MO/2026/001",
    }, mScope);

    expect(res.rows).toHaveLength(1);
    expect(res.rows[0].name).toBe("WH/MO/2026/001");
    expect(res.rows[0].quantity).toBe(50);
    expect(res.rows[0].productionStatus).toBe("in_production");
    expect(res.rows[0].source).toBe("SO-2026-901");
    expect(res.rows[0].productId).toBe(String(finishedLens._id));
    expect(res.rows[0].bomId).toBe(String(sampleBom._id));
  });

  it("filters production orders by productionStatus and totals quantities via sum operation", async () => {
    const res: any = await runReadTool("manufacturing_lookup", {
      entity: "production_order",
      status: "in_production",
    }, mScope);

    expect(res.rows).toHaveLength(1);
    expect(res.rows[0].name).toBe("WH/MO/2026/001");

    const sumRes: any = await runReadTool("manufacturing_lookup", {
      entity: "production_order",
      operation: "sum",
    }, mScope);

    // 50 + 100 + 80 + 25 + 15 = 270
    expect(sumRes.sum).toBe(270);
    expect(sumRes.total).toBe(5);
  });

  it("looks up active work orders excluding planned and finished orders", async () => {
    const res: any = await runReadTool("manufacturing_lookup", {
      entity: "work_order",
    }, mScope);

    const orderNames = res.rows.map((r: any) => r.name);
    expect(orderNames).toContain("WH/MO/2026/001"); // in_production
    expect(orderNames).toContain("WH/MO/2026/004"); // qc_pending
    expect(orderNames).toContain("WH/MO/2026/005"); // rework
    expect(orderNames).not.toContain("WH/MO/2026/002"); // demand_forecast (excluded)
    expect(orderNames).not.toContain("WH/MO/2026/003"); // finished (excluded)
  });

  it("looks up bills of materials (BOM) resolving linked finished product", async () => {
    const res: any = await runReadTool("manufacturing_lookup", {
      entity: "bom",
      name: "BOM/POLY/2026/01",
    }, mScope);

    expect(res.rows).toHaveLength(1);
    expect(res.rows[0].reference).toBe("BOM/POLY/2026/01");
    expect(res.rows[0].bomType).toBe("mrp");
    expect(res.rows[0].quantity).toBe(1);
    expect(res.rows[0].productId).toBe(String(finishedLens._id));
    expect(res.rows[0].flexibleConsumption).toBe("allowed");
  });

  it("looks up item BOMs via manufacturing_lookup", async () => {
    const rawItem = await Item.create({
      tenantId,
      name: "Standard Lens Blank",
      unit: "Pcs",
      createdBy: prodMgrUserId,
    });
    await ItemBOM.create({
      tenantId,
      name: "Item Assembly Recipe",
      bomNumber: "IBOM-001",
      itemToProduceId: rawItem._id,
      quantity: 5,
      components: [{ itemId: rawItem._id, quantity: 5 }],
      createdBy: prodMgrUserId,
    });

    const res: any = await runReadTool("manufacturing_lookup", {
      entity: "item_bom",
      name: "IBOM-001",
    }, mScope);

    expect(res.rows).toHaveLength(1);
    expect(res.rows[0].bomNumber).toBe("IBOM-001");
    expect(res.rows[0].quantity).toBe(5);
  });

  it("computes overall plant metrics via manufacturing_summary", async () => {
    const res: any = await runReadTool("manufacturing_summary", {}, mScope);

    expect(res.rows).toHaveLength(1);
    const summary = res.rows[0];
    expect(summary.totalOrders).toBe(5);
    expect(summary.demandForecast).toBe(1);
    expect(summary.inProduction).toBe(1);
    expect(summary.qcPending).toBe(1);
    expect(summary.rework).toBe(1);
    expect(summary.activeWorkOrders).toBe(3); // inProduction (1) + qcPending (1) + rework (1)
    expect(summary.finished).toBe(1);
    expect(summary.totalBoms).toBe(1);
  });

  it("accurately counts active work orders across all six active stages (material_reserved, material_issued, in_production, qc_pending, rework, qc_failed) in lookup and summary", async () => {
    // Clean slate for this test
    await ManufacturingOrder.deleteMany({ tenantId });

    // Fixtures for all six active stages
    const activeStages = [
      { name: "MO/STAGE/01", status: "material_reserved", qty: 10 },
      { name: "MO/STAGE/02", status: "material_issued", qty: 20 },
      { name: "MO/STAGE/03", status: "in_production", qty: 30 },
      { name: "MO/STAGE/04", status: "qc_pending", qty: 40 },
      { name: "MO/STAGE/05", status: "rework", qty: 50 },
      { name: "MO/STAGE/06", status: "qc_failed", qty: 60 },
    ];

    // Non-active stages that must be strictly excluded from activeWorkOrders
    const inactiveStages = [
      { name: "MO/STAGE/PLAN", status: "demand_forecast", qty: 100 },
      { name: "MO/STAGE/DONE", status: "finished", qty: 200 },
      { name: "MO/STAGE/CANCEL", status: "cancelled", qty: 300 },
    ];

    for (const s of [...activeStages, ...inactiveStages]) {
      await ManufacturingOrder.create({
        tenantId,
        header: {
          name: s.name,
          productId: finishedLens._id,
          quantity: s.qty,
        },
        status: s.status === "finished" ? "closed" : s.status === "cancelled" ? "cancelled" : s.status === "demand_forecast" ? "draft" : "approved",
        productionStatus: s.status,
      });
    }

    // 1. manufacturing_lookup for work_order must return exactly the 6 active stages
    const lookupRes: any = await runReadTool("manufacturing_lookup", {
      entity: "work_order",
    }, mScope);

    expect(lookupRes.rows).toHaveLength(6);
    const lookupNames = lookupRes.rows.map((r: any) => r.name);
    for (const s of activeStages) {
      expect(lookupNames).toContain(s.name);
    }
    expect(lookupNames).not.toContain("MO/STAGE/PLAN");
    expect(lookupNames).not.toContain("MO/STAGE/DONE");
    expect(lookupNames).not.toContain("MO/STAGE/CANCEL");

    // 2. manufacturing_summary must report activeWorkOrders exactly equal to 6
    const summaryRes: any = await runReadTool("manufacturing_summary", {}, mScope);
    const summary = summaryRes.rows[0];

    expect(summary.totalOrders).toBe(9); // 6 active + 1 forecast + 1 finished + 1 cancelled
    expect(summary.activeWorkOrders).toBe(6); // EXACTLY the 6 active stages, counted once
    expect(summary.demandForecast).toBe(1);
    expect(summary.finished).toBe(1);
  });

  it("preserves legacy compatibility for records without productionStatus without double counting", async () => {
    // Clean slate for this test
    await ManufacturingOrder.deleteMany({ tenantId });

    // 1. Legacy record with status="in_progress" and no productionStatus (qty: 10)
    await ManufacturingOrder.collection.insertOne({
      tenantId,
      header: {
        name: "MO/LEGACY/IN_PROG",
        productId: finishedLens._id,
        quantity: 10,
      },
      status: "in_progress",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // 2. Legacy record with status="to_close" and null productionStatus (qty: 20)
    await ManufacturingOrder.collection.insertOne({
      tenantId,
      header: {
        name: "MO/LEGACY/TO_CLOSE",
        productId: finishedLens._id,
        quantity: 20,
      },
      status: "to_close",
      productionStatus: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // 3. Modern active record with productionStatus="material_issued" (qty: 30)
    await ManufacturingOrder.collection.insertOne({
      tenantId,
      header: {
        name: "MO/MODERN/ISSUED",
        productId: finishedLens._id,
        quantity: 30,
      },
      status: "approved",
      productionStatus: "material_issued",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // 4. Overlapping record with BOTH productionStatus="in_production" AND status="in_progress" (qty: 40)
    // Must be counted EXACTLY ONCE (no double counting)
    await ManufacturingOrder.collection.insertOne({
      tenantId,
      header: {
        name: "MO/DUAL/IN_PROD",
        productId: finishedLens._id,
        quantity: 40,
      },
      status: "in_progress",
      productionStatus: "in_production",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // 5. Inactive records that must NOT be counted as active work orders:
    // a. Legacy draft (qty: 100)
    await ManufacturingOrder.collection.insertOne({
      tenantId,
      header: { name: "MO/LEGACY/DRAFT", productId: finishedLens._id, quantity: 100 },
      status: "draft",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    // b. Legacy done (qty: 200)
    await ManufacturingOrder.collection.insertOne({
      tenantId,
      header: { name: "MO/LEGACY/DONE", productId: finishedLens._id, quantity: 200 },
      status: "done",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    // c. Modern finished (qty: 300)
    await ManufacturingOrder.collection.insertOne({
      tenantId,
      header: { name: "MO/MODERN/FINISHED", productId: finishedLens._id, quantity: 300 },
      status: "closed",
      productionStatus: "finished",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // 1. manufacturing_lookup for work_order
    const lookupRes: any = await runReadTool("manufacturing_lookup", {
      entity: "work_order",
    }, mScope);

    expect(lookupRes.rows).toHaveLength(4);
    const names = lookupRes.rows.map((r: any) => r.name);
    expect(names).toContain("MO/LEGACY/IN_PROG");
    expect(names).toContain("MO/LEGACY/TO_CLOSE");
    expect(names).toContain("MO/MODERN/ISSUED");
    expect(names).toContain("MO/DUAL/IN_PROD");
    expect(names).not.toContain("MO/LEGACY/DRAFT");
    expect(names).not.toContain("MO/LEGACY/DONE");
    expect(names).not.toContain("MO/MODERN/FINISHED");

    // 2. Sum operation on work_order to verify no double counting in aggregation
    const sumRes: any = await runReadTool("manufacturing_lookup", {
      entity: "work_order",
      operation: "sum",
    }, mScope);
    expect(sumRes.sum).toBe(100);
    expect(sumRes.total).toBe(4);

    // 3. manufacturing_summary verification
    const summaryRes: any = await runReadTool("manufacturing_summary", {}, mScope);
    const summary = summaryRes.rows[0];

    expect(summary.totalOrders).toBe(7);
    expect(summary.activeWorkOrders).toBe(4); // 2 legacy + 1 modern + 1 dual (no double counting)
    expect(summary.inProduction).toBe(3); // MO/LEGACY/IN_PROG + MO/MODERN/ISSUED + MO/DUAL/IN_PROD
    expect(summary.qcPending).toBe(1); // MO/LEGACY/TO_CLOSE
    expect(summary.demandForecast).toBe(1); // MO/LEGACY/DRAFT
    expect(summary.finished).toBe(2); // MO/LEGACY/DONE + MO/MODERN/FINISHED
  });

  it("inspects production order details including component consumption and live inventory shortages", async () => {
    const res: any = await runReadTool("production_order_details", {
      order: "WH/MO/2026/001",
    }, mScope);

    expect(res.rows).toHaveLength(1);
    const detail = res.rows[0];
    expect(detail.orderName).toBe("WH/MO/2026/001");
    expect(detail.finishedProduct).toBe("Precision Polycarbonate Lens");
    expect(detail.productCode).toBe("LENS-POLY-01");
    expect(detail.quantity).toBe(50);
    expect(detail.productionStatus).toBe("in_production");
    expect(detail.responsible).toBe("Production Head");
    expect(detail.reworkCount).toBe(1);

    // Verify stockScope communication
    expect(detail.stockScope).toBe("tenant_wide");
    expect(detail.stockScopeNote).toContain("tenant-wide inventory across all locations");

    // Verify components tracking
    expect(detail.components).toHaveLength(2);

    // Component 1 (Monomer): toConsume=100, consumed=40, needed=60, onHand=150 -> shortage=0
    const comp1 = detail.components.find((c: any) => c.productCode === "RAW-MONO-10");
    expect(comp1).toBeDefined();
    expect(comp1.toConsume).toBe(100);
    expect(comp1.consumed).toBe(40);
    expect(comp1.onHand).toBe(150);
    expect(comp1.shortage).toBe(0);
    expect(comp1.stockScope).toBe("tenant_wide");

    // Component 2 (Coating): toConsume=50, consumed=10, needed=40, onHand=10 -> shortage=30!
    const comp2 = detail.components.find((c: any) => c.productCode === "RAW-COAT-05");
    expect(comp2).toBeDefined();
    expect(comp2.toConsume).toBe(50);
    expect(comp2.consumed).toBe(10);
    expect(comp2.onHand).toBe(10);
    expect(comp2.shortage).toBe(30);
    expect(comp2.stockScope).toBe("tenant_wide");

    expect(detail.componentsWithShortages).toBe(1);
  });

  it("inspects bill of materials recipe details and live inventory stock via bom_details", async () => {
    const res: any = await runReadTool("bom_details", {
      bom: "BOM/POLY/2026/01",
    }, mScope);

    expect(res.rows).toHaveLength(1);
    const bDetail = res.rows[0];
    expect(bDetail.reference).toBe("BOM/POLY/2026/01");
    expect(bDetail.finishedProduct).toBe("Precision Polycarbonate Lens");
    expect(bDetail.yieldQuantity).toBe(1);
    expect(bDetail.flexibleConsumption).toBe("allowed");
    expect(bDetail.manufLeadTimeDays).toBe(3);
    expect(bDetail.stockScope).toBe("tenant_wide");
    expect(bDetail.stockScopeNote).toContain("tenant-wide inventory across all locations");
    expect(bDetail.components).toHaveLength(2);

    const compPoly = bDetail.components.find((c: any) => c.productCode === "RAW-MONO-10");
    expect(compPoly.quantityPerBatch).toBe(2);
    expect(compPoly.onHand).toBe(150);
    expect(compPoly.stockScope).toBe("tenant_wide");
  });

  it("returns clear errors on missing or invalid order and BOM references", async () => {
    const badOrder: any = await runReadTool("production_order_details", {
      order: "WH/MO/NONEXISTENT",
    }, mScope);
    expect(badOrder.error).toContain('No manufacturing order matching "WH/MO/NONEXISTENT" was found in your workspace.');

    const badBom: any = await runReadTool("bom_details", {
      bom: "BOM/NONEXISTENT",
    }, mScope);
    expect(badBom.error).toContain('No Bill of Materials matching "BOM/NONEXISTENT" was found in your workspace.');
  });

  it("enforces tenant isolation across all manufacturing reads (never exposes foreign orders or BOMs)", async () => {
    const foreignLookup: any = await runReadTool("manufacturing_lookup", {
      entity: "production_order",
      name: "WH/MO/FOREIGN/999",
    }, mScope);
    expect(foreignLookup.rows).toHaveLength(0);

    const foreignDetail: any = await runReadTool("production_order_details", {
      orderId: String(foreignMo._id),
    }, mScope);
    expect(foreignDetail.error).toContain("No manufacturing order matching");

    const foreignSummary: any = await runReadTool("manufacturing_summary", {}, {
      tenantId: otherTenant,
      userId: prodMgrUserId,
      role: "manufacturing",
    });
    // In otherTenant, only foreignMo exists
    expect(foreignSummary.rows[0].totalOrders).toBe(1);
    expect(foreignSummary.rows[0].totalBoms).toBe(0);
  });

  it("enforces role gating (sales and HR roles cannot access manufacturing tools)", async () => {
    const { toolSpecsFor } = await import("@/lib/ai/brain/catalogue");
    const salesTools = (await toolSpecsFor({ tenantId, userId: salesUserId, role: "sales" })).map((t) => t.name);
    expect(salesTools).not.toContain("manufacturing_lookup");
    expect(salesTools).not.toContain("manufacturing_summary");
    expect(salesTools).not.toContain("production_order_details");
    expect(salesTools).not.toContain("bom_details");
    expect(salesTools).not.toContain("create_production_order");

    const hrTools = (await toolSpecsFor({ tenantId, userId: salesUserId, role: "hr" })).map((t) => t.name);
    expect(hrTools).not.toContain("manufacturing_lookup");
    expect(hrTools).not.toContain("create_production_order");

    // Production staff and production manager CAN access manufacturing tools
    const staffTools = (await toolSpecsFor({ tenantId, userId: prodStaffUserId, role: "manufacturing" })).map((t) => t.name);
    expect(staffTools).toContain("manufacturing_lookup");
    expect(staffTools).toContain("manufacturing_summary");
    expect(staffTools).toContain("production_order_details");
    expect(staffTools).toContain("bom_details");
    expect(staffTools).toContain("create_production_order");
  });

  it("lets manufacturing users reach the Brain from the manufacturing chat only while it is on", async () => {
    const prevFlag = process.env.AI_BRAIN_ENABLED;
    const conv = randomUUID();

    try {
      // Flag OFF
      delete process.env.AI_BRAIN_ENABLED;
      const off = await ask("Show active work orders", conv, asProductionMgr);
      expect(off).toBeNull();

      // Flag ON
      process.env.AI_BRAIN_ENABLED = "true";
      h.callModel.mockResolvedValueOnce(modelCalls({ name: "manufacturing_summary", args: {} }));
      h.callModel.mockResolvedValueOnce(modelText("There are 2 active work orders currently on the shop floor."));

      const on = await ask("Show active work orders", conv, asProductionMgr);
      expect(on?.message).toBe("There are 2 active work orders currently on the shop floor.");
    } finally {
      process.env.AI_BRAIN_ENABLED = prevFlag;
    }
  });

  const proposeOrder = async (args: Record<string, unknown>, conv = randomUUID(), opts: Parameters<typeof ask>[2] = asProductionMgr) => {
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_production_order", args }));
    return { conv, reply: (await ask("xyzzy create production order", conv, opts))?.message ?? "" };
  };

  it("proposes a draft production order with preview, validates component requirements against BOM, and executes in demand_forecast with zero stock moves", async () => {
    const { conv, reply } = await proposeOrder({
      product: "Precision Polycarbonate Lens",
      quantity: 35,
      scheduledDate: "2026-11-20",
      responsible: "Production Head",
    });

    expect(reply).toContain("Precision Polycarbonate Lens");
    expect(reply).toContain("35");
    expect(reply).toContain("Demand / Forecast");
    expect(reply).toContain("BOM/POLY/2026/01");

    // Verify preview dictionary directly
    const { COMMAND_ACTIONS: actions } = await import("@/lib/ai/commandActions");
    const previewRes = await actions.create_production_order.buildPreview({
      product: "Precision Polycarbonate Lens",
      quantity: 35,
      scheduledDate: "2026-11-20",
      responsible: "Production Head",
    }, tenantId);

    expect(previewRes.preview["Product to Produce"]).toContain("Precision Polycarbonate Lens (LENS-POLY-01)");
    expect(previewRes.preview["Quantity to Produce"]).toBe("35 Pairs");
    expect(previewRes.preview["Bill of Materials (BOM)"]).toBe("BOM/POLY/2026/01");
    expect(previewRes.preview["Stage"]).toContain("Demand / Forecast");
    expect(previewRes.preview["Scheduled Date"]).toBe("2026-11-20");
    expect(previewRes.preview["Component Requirements"]).toContain("Optical Grade Monomer: 70 Kg");
    expect(previewRes.preview["Component Requirements"]).toContain("Anti-Reflective Hydrophobic Coating: 35 Liters");
    expect(previewRes.preview["Responsible Person"]).toContain("Production Head");
    expect(previewRes.preview["Stock Posting"]).toContain("no stock reserved or issued");

    // No MO created before confirmation
    expect(await ManufacturingOrder.countDocuments({ tenantId, "header.quantity": 35 })).toBe(0);

    // Confirm plan execution
    const done = await ask("confirm plan", conv, asProductionMgr);
    expect(done?.message).toMatch(/done and verified/i);

    // Verify DB record
    const created: any = await ManufacturingOrder.findOne({ tenantId, "header.quantity": 35 }).lean();
    expect(created).toBeTruthy();
    expect(String(created.header?.productId)).toBe(String(finishedLens._id));
    expect(created.header?.quantity).toBe(35);
    expect(created.productionStatus).toBe("demand_forecast");
    expect(created.status).toBe("draft");
    expect(created.components_tab).toHaveLength(2);

    const compPoly = created.components_tab.find((c: any) => String(c.productId) === String(rawPoly._id));
    const compCoat = created.components_tab.find((c: any) => String(c.productId) === String(rawCoating._id));
    expect(compPoly.toConsume).toBe(70);
    expect(compPoly.consumed).toBe(0);
    expect(compCoat.toConsume).toBe(35);
    expect(compCoat.consumed).toBe(0);

    // Verify zero stock changes
    const polyStock = await Stock.find({ tenantId, product: rawPoly._id }).lean();
    expect(polyStock).toHaveLength(1);
    expect(polyStock[0].quantity).toBe(150);

    // Verify CrmAuditLog
    const audit = await CrmAuditLog.findOne({
      tenantId,
      record_id: created._id,
      record_type: "ManufacturingOrder",
      action: "created",
    }).lean();
    expect(audit).toBeTruthy();
    expect((audit as any)?.new_value).toContain("demand_forecast");
  });

  it("automatically resolves active BOM and responsible user when omitted", async () => {
    const { conv, reply } = await proposeOrder({
      product: "LENS-POLY-01",
      quantity: 10,
    });

    expect(reply).toContain("BOM/POLY/2026/01");

    const done = await ask("confirm plan", conv, asProductionMgr);
    expect(done?.message).toMatch(/done and verified/i);

    const created: any = await ManufacturingOrder.findOne({ tenantId, "header.quantity": 10 }).lean();
    expect(created).toBeTruthy();
    expect(String(created.header?.bomId)).toBe(String(sampleBom._id));
    expect(String(created.header?.responsibleId)).toBe(prodMgrUserId);
  });

  it("rejects input with precheck validation errors (missing product, non-positive quantity, invalid date)", async () => {
    const noProd = await proposeOrder({ quantity: 10 });
    expect(noProd.reply).toContain("Which product would you like to produce?");

    const zeroQty = await proposeOrder({ product: "LENS-POLY-01", quantity: 0 });
    expect(zeroQty.reply).toContain("Quantity must be a positive number greater than zero.");

    const negQty = await proposeOrder({ product: "LENS-POLY-01", quantity: -5 });
    expect(negQty.reply).toContain("Quantity must be a positive number greater than zero.");

    const strQty = await proposeOrder({ product: "LENS-POLY-01", quantity: "not-a-number" });
    expect(strQty.reply).toContain("Quantity must be a positive number greater than zero.");

    const badDate = await proposeOrder({ product: "LENS-POLY-01", quantity: 10, scheduledDate: "invalid-date-format" });
    expect(badDate.reply).toContain('Invalid scheduled date: "invalid-date-format"');
  });

  it("rejects non-existent product, foreign-tenant product, and BOM/product mismatch at plan time", async () => {
    const { COMMAND_ACTIONS: actions } = await import("@/lib/ai/commandActions");

    // Non-existent product
    await expect(actions.create_production_order.buildPreview({
      product: "NON_EXISTENT_LENS_PRODUCT",
      quantity: 10,
    }, tenantId)).rejects.toThrow(/No product matching/);

    // Foreign-tenant product
    await Product.create({
      tenantId: otherTenant,
      createdBy: prodMgrUserId,
      header: { name: "Other Tenant Secret Lens", sale_ok: true, purchase_ok: false, can_be_expensed: false },
      tab_general_information: { type: "consu", default_code: "OTHER-LENS" },
    });
    await expect(actions.create_production_order.buildPreview({
      product: "Other Tenant Secret Lens",
      quantity: 10,
    }, tenantId)).rejects.toThrow(/No product matching/);

    // BOM / Product mismatch
    await Product.create({
      tenantId,
      createdBy: prodMgrUserId,
      header: { name: "Different Frame Accessory", sale_ok: true, purchase_ok: false, can_be_expensed: false },
      tab_general_information: { type: "consu", default_code: "FRAME-01" },
    });
    await expect(actions.create_production_order.buildPreview({
      product: "FRAME-01",
      bom: "BOM/POLY/2026/01",
      quantity: 10,
    }, tenantId)).rejects.toThrow(/is for product "Precision Polycarbonate Lens", not for "Different Frame Accessory"/);
  });

  it("enforces role gating (unauthorized roles cannot execute create_production_order)", async () => {
    const { COMMAND_ACTIONS: actions } = await import("@/lib/ai/commandActions");
    await actions.create_production_order.buildPreview({
      product: "Precision Polycarbonate Lens",
      quantity: 15,
    }, tenantId);

    // Sales role cannot execute
    await expect(actions.create_production_order.execute({
      product: "Precision Polycarbonate Lens",
      quantity: 15,
    }, tenantId, salesUserId)).rejects.toThrow(/Unauthorized: your role does not have permission/);
  });

  it("cancels proposal without creating records when user cancels plan", async () => {
    const countBefore = await ManufacturingOrder.countDocuments({ tenantId });
    const { conv } = await proposeOrder({
      product: "Precision Polycarbonate Lens",
      quantity: 99,
    });

    const cancelled = await ask("cancel plan", conv, asProductionMgr);
    expect(cancelled?.message).toMatch(/plan.*cancelled/i);

    const countAfter = await ManufacturingOrder.countDocuments({ tenantId });
    expect(countAfter).toBe(countBefore);
  });

  it("enforces idempotency / run-once protection on repeated plan confirmation", async () => {
    const { conv } = await proposeOrder({
      product: "Precision Polycarbonate Lens",
      quantity: 42,
    });

    const done1 = await ask("confirm plan", conv, asProductionMgr);
    expect(done1?.message).toMatch(/done and verified/i);

    const count1 = await ManufacturingOrder.countDocuments({ tenantId, "header.quantity": 42 });
    expect(count1).toBe(1);

    // Confirming again must NOT create another order
    const done2 = await ask("confirm plan", conv, asProductionMgr);
    expect(done2?.message).toMatch(/There's no plan waiting for confirmation|already.*(executed|completed)|nothing.*to.*run/i);

    const count2 = await ManufacturingOrder.countDocuments({ tenantId, "header.quantity": 42 });
    expect(count2).toBe(1);
  });

  it("verifies created order via verify helper and rejects foreign or non-forecast orders", async () => {
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const verify = WRITE_TOOLS.create_production_order.verify;

    // Forecast order in tenant verified
    expect(await verify(String(forecastMo._id), {}, tenantId)).toBe(true);
    expect(await verify("WH/MO/2026/002", {}, tenantId)).toBe(true);

    // Foreign order rejected
    expect(await verify(String(forecastMo._id), {}, otherTenant)).toBe(false);

    // Active (non-forecast) order rejected
    expect(await verify(String(activeMo._id), {}, tenantId)).toBe(false);

    // Non-existent order rejected
    expect(await verify("WH/MO/NONEXISTENT", {}, tenantId)).toBe(false);
  });

  it("enforces authentication context, tenant isolation, and author verification in createProductionOrderViaRoute", async () => {
    const { createProductionOrderViaRoute } = await import("@/lib/ai/brain/routeAdapter");

    const validBody = {
      header: {
        productId: String(finishedLens._id),
        quantity: 12,
        bomId: String(sampleBom._id),
      },
      components_tab: [
        { productId: rawPoly._id, toConsume: 24, consumed: 0 },
      ],
      productionStatus: "demand_forecast",
      status: "draft",
    };

    // 1. Unauthenticated session check (when auth() returns null)
    h.auth.mockResolvedValueOnce(null);
    await expect(createProductionOrderViaRoute(validBody, { tenantId, userId: prodMgrUserId }))
      .rejects.toThrow(/Unauthorized|permissions/i);

    // 2. Tenant isolation check (when auth() returns a different tenant than scope.tenantId)
    h.auth.mockResolvedValueOnce({
      user: { tenantId: otherTenant, id: prodMgrUserId, role: "manufacturing", userRole: "production-manager" },
    });
    await expect(createProductionOrderViaRoute(validBody, { tenantId, userId: prodMgrUserId }))
      .rejects.toThrow(/different workspace/i);

    // 3. User session mismatch check (when auth() returns a different user than scope.userId)
    const strangerUserId = new mongoose.Types.ObjectId().toString();
    h.auth.mockResolvedValueOnce({
      user: { tenantId, id: strangerUserId, role: "manufacturing", userRole: "production-manager" },
    });
    await expect(createProductionOrderViaRoute(validBody, { tenantId, userId: prodMgrUserId }))
      .rejects.toThrow(/different workspace or session/i);

    // 4. Parameter manipulation check: tampering with body.tenantId does NOT override route's session tenant
    h.auth.mockResolvedValueOnce({
      user: { tenantId, id: prodMgrUserId, role: "manufacturing", userRole: "production-manager" },
    });
    const tamperedBody = {
      ...validBody,
      tenantId: otherTenant, // attacker tries to inject otherTenant into body
    };
    const order = await createProductionOrderViaRoute(tamperedBody, { tenantId, userId: prodMgrUserId });
    expect(order).toBeTruthy();
    expect(String(order._id)).toBeDefined();

    // Verify in database: order was strictly saved under tenantId, NOT otherTenant!
    const savedOrder: any = await ManufacturingOrder.findById(order._id).lean();
    expect(savedOrder.tenantId).toBe(tenantId);
    expect(savedOrder.tenantId).not.toBe(otherTenant);
    expect(savedOrder.chatter?.[0]?.authorId?.toString()).toBe(prodMgrUserId);
  });

  it("handles post-create verification failure: warns of uncertain outcome and NEVER claims nothing changed", async () => {
    const { WRITE_TOOLS } = await import("@/lib/ai/brain/catalogue");
    const origVerify = WRITE_TOOLS.create_production_order.verify;

    // Simulate verification failing after successful database write (e.g. replica lag or verification timeout)
    WRITE_TOOLS.create_production_order.verify = async () => false;

    try {
      const { conv } = await proposeOrder({
        product: "Precision Polycarbonate Lens",
        quantity: 55,
      });

      const result = await ask("confirm plan", conv, asProductionMgr);

      // 1. Must report an uncertain outcome and warn the user to check records
      expect(result?.message).toContain("Execution stopped with an uncertain outcome. Changes may have been saved in your workspace — please check your records before retrying:");
      expect(result?.message).toContain("it ran, but the result could not be verified in the database — please check your records before retrying");

      // 2. Must NEVER claim "Nothing was changed"
      expect(result?.message).not.toContain("Nothing was changed");

      // 3. Database write DID succeed in reality
      const mo = await ManufacturingOrder.findOne({ tenantId, "header.quantity": 55 }).lean();
      expect(mo).toBeTruthy();

      // 4. Run-once protection is preserved: proposal is marked EXECUTED and cannot be run again
      const proposal: any = await AiCommandProposal.findOne({ tenantId, actionType: "ai_plan", "params.conversationId": conv }).lean();
      expect(proposal.status).toBe("executed");

      const secondRun = await ask("confirm plan", conv, asProductionMgr);
      expect(secondRun?.message).toMatch(/There's no plan waiting for confirmation/i);
    } finally {
      WRITE_TOOLS.create_production_order.verify = origVerify;
    }
  });

  it("performs read-back reconciliation on response parse failure using stable idempotency key", async () => {
    const { createProductionOrderViaRoute } = await import("@/lib/ai/brain/routeAdapter");
    const testIdemKey = `idem-parse-test-${randomUUID()}`;

    const validBody = {
      header: {
        productId: String(finishedLens._id),
        quantity: 18,
        bomId: String(sampleBom._id),
      },
      components_tab: [
        { productId: rawPoly._id, toConsume: 36, consumed: 0 },
      ],
      miscellaneous: {
        source: `AI-PLAN-${testIdemKey}`,
      },
      demandSource: {
        type: "forecast",
        referenceId: testIdemKey,
      },
      productionStatus: "demand_forecast",
      status: "draft",
    };

    h.auth.mockResolvedValueOnce({
      user: { tenantId, id: prodMgrUserId, role: "manufacturing", userRole: "production-manager" },
    });

    // Mock Response.prototype.json to simulate response stream / parsing failure after DB write
    const origJson = Response.prototype.json;
    Response.prototype.json = async function () {
      throw new SyntaxError("Unexpected token in JSON at position 0");
    };

    try {
      // Despite json() parsing failing, read-back reconciliation resolves the created order by idempotencyKey
      const order = await createProductionOrderViaRoute(validBody, { tenantId, userId: prodMgrUserId }, testIdemKey);
      expect(order).toBeTruthy();
      expect(order.header?.quantity).toBe(18);

      const savedMo = await ManufacturingOrder.findOne({ tenantId, "demandSource.referenceId": testIdemKey }).lean<any>();
      expect(savedMo).toBeTruthy();
      expect(String(savedMo._id)).toBe(String(order._id));
    } finally {
      Response.prototype.json = origJson;
    }
  });

  it("throws uncertain error when response parsing fails without recoverable idempotency key", async () => {
    const { createProductionOrderViaRoute } = await import("@/lib/ai/brain/routeAdapter");

    const validBody = {
      header: {
        productId: String(finishedLens._id),
        quantity: 19,
        bomId: String(sampleBom._id),
      },
      components_tab: [
        { productId: rawPoly._id, toConsume: 38, consumed: 0 },
      ],
      productionStatus: "demand_forecast",
      status: "draft",
    };

    h.auth.mockResolvedValueOnce({
      user: { tenantId, id: prodMgrUserId, role: "manufacturing", userRole: "production-manager" },
    });

    const origJson = Response.prototype.json;
    Response.prototype.json = async function () {
      throw new SyntaxError("Unexpected token in JSON at position 0");
    };

    try {
      let threw: any;
      try {
        await createProductionOrderViaRoute(validBody, { tenantId, userId: prodMgrUserId });
      } catch (err) {
        threw = err;
      }
      expect(threw).toBeTruthy();
      expect(threw.isUncertain).toBe(true);
      expect(threw.message).toMatch(/Order creation response could not be parsed/i);
    } finally {
      Response.prototype.json = origJson;
    }
  });

  it("prevents duplicate creation on retry via pre-execution read-back reconciliation", async () => {
    const { COMMAND_ACTIONS: actions } = await import("@/lib/ai/commandActions");
    const testIdemKey = `idem-dup-prevention-${randomUUID()}`;

    h.auth.mockResolvedValue({
      user: { tenantId, id: prodMgrUserId, role: "manufacturing", userRole: "production-manager" },
    });

    const params = {
      product: "Precision Polycarbonate Lens",
      quantity: 22,
    };

    // First execution: creates the order
    const firstExec = await actions.create_production_order.execute(params, tenantId, prodMgrUserId, { idempotencyKey: testIdemKey });
    expect(firstExec.resultRef).toBeDefined();

    const countAfterFirst = await ManufacturingOrder.countDocuments({
      tenantId,
      $or: [
        { "miscellaneous.source": `AI-PLAN-${testIdemKey}` },
        { "demandSource.referenceId": testIdemKey },
      ],
    });
    expect(countAfterFirst).toBe(1);

    // Second execution (e.g. retry after uncertain outcome or connection drop)
    const secondExec = await actions.create_production_order.execute(params, tenantId, prodMgrUserId, { idempotencyKey: testIdemKey });
    expect(secondExec.resultRef).toBe(firstExec.resultRef);

    // Document count MUST remain exactly 1 — no duplicate was created
    const countAfterSecond = await ManufacturingOrder.countDocuments({
      tenantId,
      $or: [
        { "miscellaneous.source": `AI-PLAN-${testIdemKey}` },
        { "demandSource.referenceId": testIdemKey },
      ],
    });
    expect(countAfterSecond).toBe(1);
  });

  it("marks session-context mismatch as uncertain and confirms executor never reports nothing changed", async () => {
    const { createProductionOrderViaRoute } = await import("@/lib/ai/brain/routeAdapter");

    const validBody = {
      header: {
        productId: String(finishedLens._id),
        quantity: 26,
        bomId: String(sampleBom._id),
      },
      components_tab: [
        { productId: rawPoly._id, toConsume: 52, consumed: 0 },
      ],
      productionStatus: "demand_forecast",
      status: "draft",
    };

    const strangerUserId = new mongoose.Types.ObjectId().toString();
    h.auth.mockResolvedValueOnce({
      user: { tenantId, id: strangerUserId, role: "manufacturing", userRole: "production-manager" },
    });

    let threw: any;
    try {
      await createProductionOrderViaRoute(validBody, { tenantId, userId: prodMgrUserId });
    } catch (err) {
      threw = err;
    }
    expect(threw).toBeTruthy();
    expect(threw.isUncertain).toBe(true);
    expect(threw.message).toMatch(/different workspace or session/i);
  });

  it("accurately reports 'Nothing was changed' when a failure is definitely pre-write", async () => {
    // Propose an order with invalid arguments that triggers a precheck failure during proposal
    const { reply } = await proposeOrder({
      product: "Precision Polycarbonate Lens",
      quantity: -10, // Definite pre-write rejection
    });

    expect(reply).toContain("Quantity must be a positive number greater than zero.");
    expect(reply).toContain("Nothing was changed.");
    expect(await ManufacturingOrder.countDocuments({ tenantId, "header.quantity": -10 })).toBe(0);
  });

  it("guarantees atomic single-execution when two confirmations run concurrently on the same proposal", async () => {
    const { conv } = await proposeOrder({
      product: "Precision Polycarbonate Lens",
      quantity: 67,
    });

    // Run two confirmPlan calls concurrently on the same pending proposal
    const [res1, res2] = await Promise.allSettled([
      ask("confirm plan", conv, asProductionMgr),
      ask("confirm plan", conv, asProductionMgr),
    ]);

    // Exactly one must succeed, and the other must be rejected by the atomic proposal lock
    const fulfilled = [res1, res2].filter((r) => r.status === "fulfilled" && (r as any).value?.message?.includes("done and verified"));
    const lockedOut = [res1, res2].filter((r) => r.status === "rejected" && String((r as any).reason).includes("already being run") || (r.status === "fulfilled" && (r as any).value?.message?.includes("already")));

    expect(fulfilled).toHaveLength(1);
    expect(lockedOut.length).toBeGreaterThanOrEqual(1);

    // Exactly one ManufacturingOrder was created in MongoDB — zero duplicates
    const moCount = await ManufacturingOrder.countDocuments({ tenantId, "header.quantity": 67 });
    expect(moCount).toBe(1);
  });

  it("guarantees single execution and prevents duplicate creation when two executions run concurrently with the same idempotencyKey", async () => {
    const { COMMAND_ACTIONS: actions } = await import("@/lib/ai/commandActions");
    const testIdemKey = `concurrent-idem-test-${randomUUID()}`;

    h.auth.mockResolvedValue({
      user: { tenantId, id: prodMgrUserId, role: "manufacturing", userRole: "production-manager" },
    });

    const params = {
      product: "Precision Polycarbonate Lens",
      quantity: 73,
    };

    // Run two executions concurrently using the exact same idempotencyKey
    const [res1, res2] = await Promise.all([
      actions.create_production_order.execute(params, tenantId, prodMgrUserId, { idempotencyKey: testIdemKey }),
      actions.create_production_order.execute(params, tenantId, prodMgrUserId, { idempotencyKey: testIdemKey }),
    ]);

    // Both callers receive the exact same result reference
    expect(res1.resultRef).toBeDefined();
    expect(res2.resultRef).toBe(res1.resultRef);

    // Exactly one ManufacturingOrder document was inserted in MongoDB
    const moCount = await ManufacturingOrder.countDocuments({
      tenantId,
      $or: [
        { "miscellaneous.source": `AI-PLAN-${testIdemKey}` },
        { "demandSource.referenceId": testIdemKey },
      ],
    });
    expect(moCount).toBe(1);
  });

  it("cleans up in-flight promise on rejection so subsequent retries are not stuck", async () => {
    const { COMMAND_ACTIONS: actions } = await import("@/lib/ai/commandActions");
    const testIdemKey = `in-flight-reject-test-${randomUUID()}`;

    h.auth.mockResolvedValue({
      user: { tenantId, id: prodMgrUserId, role: "manufacturing", userRole: "production-manager" },
    });

    const badParams = {
      product: "Precision Polycarbonate Lens",
      quantity: 10,
      scheduledDate: "not-a-valid-date",
    };

    // First attempt rejects due to validation
    await expect(actions.create_production_order.execute(badParams, tenantId, prodMgrUserId, { idempotencyKey: testIdemKey }))
      .rejects.toThrow(/Invalid scheduled date/i);

    // Second attempt with fixed date must succeed — promise was cleaned up, not permanently rejected
    const goodParams = {
      product: "Precision Polycarbonate Lens",
      quantity: 10,
      scheduledDate: "2026-12-01",
    };

    const retryRes = await actions.create_production_order.execute(goodParams, tenantId, prodMgrUserId, { idempotencyKey: testIdemKey });
    expect(retryRes.resultRef).toBeDefined();

    const saved = await ManufacturingOrder.findById(retryRes.resultRef).lean<any>();
    expect(saved).toBeTruthy();
    expect(saved.demandSource?.referenceId).toBe(testIdemKey);
  });

  it("derives the run-once key from the confirmed proposal on the real Brain path; model input can't set or match it", async () => {
    h.auth.mockResolvedValue({ user: { tenantId, id: prodMgrUserId, role: "manufacturing", userRole: "production-manager" } });
    // An existing order whose source looks like an AI plan key: before the fix, a model-supplied source matched it.
    const decoy = await ManufacturingOrder.create({ tenantId, header: { name: "WH/MO/DECOY", productId: finishedLens._id, quantity: 1 }, miscellaneous: { source: "AI-PLAN-decoy-key" }, demandSource: { type: "forecast", referenceId: "decoy-key" }, productionStatus: "demand_forecast", status: "draft" });
    const { conv } = await proposeOrder({ product: "Precision Polycarbonate Lens", quantity: 41, source: "AI-PLAN-decoy-key", idempotencyKey: "decoy-key", referenceKey: "decoy-key" });
    expect((await ask("confirm plan", conv, asProductionMgr))?.message).toMatch(/^Done\./);

    const proposal: any = await AiCommandProposal.findOne({ tenantId, actionType: "ai_plan", "params.conversationId": conv }).lean();
    expect(proposal.params.steps[0].args.idempotencyKey).toBeUndefined(); // stripped at planning
    const created = await ManufacturingOrder.findById(proposal.params.steps[0].resultRef).lean<any>();
    expect(String(created._id)).not.toBe(String(decoy._id));
    expect(created.header.quantity).toBe(41);
    expect(created.demandSource.referenceId).toBe(`${proposal._id}:0`);
    expect(created.miscellaneous.source).toBe(`AI-PLAN-${proposal._id}:0`);
    expect(await ManufacturingOrder.countDocuments({ tenantId, "header.quantity": 41 })).toBe(1);
    expect((await ManufacturingOrder.findById(decoy._id).lean<any>()).header.quantity).toBe(1);
  });

  it("reports an unexpected error after the write started (e.g. audit failure) as uncertain, never 'Nothing was changed'", async () => {
    h.auth.mockResolvedValue({ user: { tenantId, id: prodMgrUserId, role: "manufacturing", userRole: "production-manager" } });
    const { COMMAND_ACTIONS: actions } = await import("@/lib/ai/commandActions");
    const orig = actions.create_production_order.execute;
    actions.create_production_order.execute = async (...a: Parameters<typeof orig>) => { await orig(...a); throw new Error("audit write timed out"); };
    try {
      const { conv } = await proposeOrder({ product: "Precision Polycarbonate Lens", quantity: 43 });
      const msg = (await ask("confirm plan", conv, asProductionMgr))?.message ?? "";
      expect(msg).toMatch(/^Execution stopped with an uncertain outcome/);
      expect(msg).toMatch(/\? 1\. .*outcome uncertain, it may have been saved: an unexpected error occurred\./);
      expect(msg).not.toContain("Nothing was changed");
      expect(msg).not.toContain("audit write timed out"); // raw error text stays out of the reply
      expect(await ManufacturingOrder.countDocuments({ tenantId, "header.quantity": 43 })).toBe(1);
    } finally {
      actions.create_production_order.execute = orig;
    }
  });

  it("still says 'Nothing was changed' for a refusal raised before the write", async () => {
    h.auth.mockResolvedValue({ user: { tenantId, id: prodMgrUserId, role: "manufacturing", userRole: "production-manager" } });
    const { conv } = await proposeOrder({ product: "Precision Polycarbonate Lens", quantity: 44 });
    await Product.updateOne({ _id: finishedLens._id }, { $set: { tenantId: otherTenant } }); // product gone from this workspace
    try {
      const msg = (await ask("confirm plan", conv, asProductionMgr))?.message ?? "";
      expect(msg).toMatch(/^Nothing was changed\. The first step failed:/);
      expect(msg).toMatch(/✗ 1\./);
    } finally {
      await Product.updateOne({ _id: finishedLens._id }, { $set: { tenantId } });
    }
    expect(await ManufacturingOrder.countDocuments({ tenantId, "header.quantity": 44 })).toBe(0);
  });

  // ── Manufacturing batch 2: editing draft production orders ──
  const draftOrder = (qty = 10, extra: Record<string, unknown> = {}) => ManufacturingOrder.create({
    tenantId, header: { name: `WH/MO/EDIT-${randomUUID().slice(0, 6)}`, productId: finishedLens._id, quantity: qty, bomId: sampleBom._id },
    components_tab: [{ productId: rawPoly._id, toConsume: 2 * qty, consumed: 0 }, { productId: rawCoating._id, toConsume: qty, consumed: 0 }],
    productionStatus: "demand_forecast", status: "draft", ...extra,
  });
  const proposeUpdate = async (args: Record<string, unknown>, opts: Parameters<typeof ask>[2] = asProductionMgr) => {
    const conv = randomUUID();
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "update_production_order", args }));
    return { conv, reply: (await ask("xyzzy change production order", conv, opts))?.message ?? "" };
  };

  it("edits a Demand / Forecast order: quantity recomputes BOM components, other header fields kept, no stock moves, audited", async () => {
    h.auth.mockResolvedValue({ user: { tenantId, id: prodMgrUserId, role: "manufacturing", userRole: "production-manager" } });
    const mo = await draftOrder(10);
    const stockBefore = await Stock.countDocuments({ tenantId });
    const { conv, reply } = await proposeUpdate({ order: mo.header.name, quantity: 25, scheduledDate: "2026-12-05", notes: "Rush batch", tenantId: otherTenant, productionStatus: "finished" } as any);
    expect(reply).toMatch(/Quantity: 10 → 25/);
    expect(reply).toMatch(/components recalculated from BOM "BOM\/POLY\/2026\/01"/);
    expect(reply).toMatch(/No stock is reserved, issued or moved/);
    expect((await ask("confirm plan", conv, asProductionMgr))?.message).toMatch(/^Done\./);

    const saved: any = await ManufacturingOrder.findById(mo._id).lean();
    expect(saved.tenantId).toBe(tenantId);
    expect(saved.productionStatus).toBe("demand_forecast"); // injected productionStatus stripped
    expect(saved.header.name).toBe(mo.header.name); // dotted paths: the rest of the header is kept
    expect(String(saved.header.productId)).toBe(String(finishedLens._id));
    expect(saved.header.quantity).toBe(25);
    expect(saved.header.scheduledDate.toISOString().slice(0, 10)).toBe("2026-12-05");
    expect(saved.miscellaneous.notes).toBe("Rush batch");
    expect(saved.components_tab.map((c: any) => c.toConsume)).toEqual([50, 25]);
    expect(await Stock.countDocuments({ tenantId })).toBe(stockBefore);
    expect(await CrmAuditLog.countDocuments({ tenantId, record_type: "ManufacturingOrder", action: "updated", record_id: mo._id })).toBe(1);
  });

  it("moves a draft to Production Order or cancels it, with no stock effect; later stages are refused", async () => {
    h.auth.mockResolvedValue({ user: { tenantId, id: prodMgrUserId, role: "manufacturing", userRole: "production-manager" } });
    const stockBefore = await Stock.countDocuments({ tenantId });
    const a = await draftOrder(4);
    const { conv } = await proposeUpdate({ order: a.header.name, stage: "production_order" });
    expect((await ask("confirm plan", conv, asProductionMgr))?.message).toMatch(/^Done\./);
    const savedA: any = await ManufacturingOrder.findById(a._id).lean();
    expect(savedA.productionStatus).toBe("production_order");
    expect(savedA.chatter.some((m: any) => /demand_forecast → production_order/.test(m.body))).toBe(true);

    // Past Demand / Forecast: no further edits through the assistant.
    expect((await proposeUpdate({ order: a.header.name, quantity: 9 })).reply).toMatch(/can only change orders still in Demand \/ Forecast/);
    // Stages beyond the two no-stock moves are refused even if the model passes them.
    const b = await draftOrder(4);
    expect((await proposeUpdate({ order: b.header.name, stage: "material_reserved" })).reply).toMatch(/can only move .* to Production Order, or cancel it/);

    const c = await draftOrder(4);
    const cancel = await proposeUpdate({ order: c.header.name, stage: "cancelled" });
    expect((await ask("confirm plan", cancel.conv, asProductionMgr))?.message).toMatch(/^Done\./);
    const savedC: any = await ManufacturingOrder.findById(c._id).lean();
    expect(savedC.productionStatus).toBe("cancelled");
    expect(savedC.status).toBe("cancelled");
    expect(await Stock.countDocuments({ tenantId })).toBe(stockBefore);
  });

  it("refuses other workspaces' orders, re-checks the stage at execution, and is not offered to other roles", async () => {
    h.auth.mockResolvedValue({ user: { tenantId, id: prodMgrUserId, role: "manufacturing", userRole: "production-manager" } });
    const foreign = await ManufacturingOrder.create({ tenantId: otherTenant, header: { name: "WH/MO/FOREIGN-EDIT", productId: finishedLens._id, quantity: 3 }, productionStatus: "demand_forecast", status: "draft" });
    expect((await proposeUpdate({ order: "WH/MO/FOREIGN-EDIT", quantity: 5 })).reply).toMatch(/No production order "WH\/MO\/FOREIGN-EDIT" was found/);
    expect((await proposeUpdate({ orderId: String(foreign._id), quantity: 5 })).reply).toMatch(/was found in your workspace|No production order/);
    expect((await ManufacturingOrder.findById(foreign._id).lean<any>()).header.quantity).toBe(3);

    // A person reserves material between the plan and the confirm: the step is refused, nothing changes.
    const mo = await draftOrder(6);
    const { conv } = await proposeUpdate({ order: mo.header.name, quantity: 12 });
    await ManufacturingOrder.updateOne({ _id: mo._id }, { $set: { productionStatus: "material_reserved" } });
    expect((await ask("confirm plan", conv, asProductionMgr))?.message).toMatch(/^Nothing was changed[\s\S]*Material Reserved/);
    expect((await ManufacturingOrder.findById(mo._id).lean<any>()).header.quantity).toBe(6);

    const { toolSpecsFor } = await import("@/lib/ai/brain/catalogue");
    for (const role of ["sales", "hr", "inventory"]) {
      expect((await toolSpecsFor({ tenantId, userId: salesUserId, role })).map((t) => t.name)).not.toContain("update_production_order");
    }
  });

  it("closes the stage race: a field-only edit carries a demand_forecast guard the route itself refuses once the order moved on", async () => {
    h.auth.mockResolvedValue({ user: { tenantId, id: prodMgrUserId, role: "manufacturing", userRole: "production-manager" } });
    const { productionOrderUpdatePlan } = await import("@/lib/ai/commandActions");
    const { updateProductionOrderViaRoute } = await import("@/lib/ai/brain/routeAdapter");
    const mo = await draftOrder(7);
    const plan = await productionOrderUpdatePlan({ order: mo.header.name, quantity: 14 }, tenantId);
    expect(plan.body.expectedProductionStatus).toBe("demand_forecast");

    // A person reserves material after the execution-time check, before the PATCH: the route refuses, nothing is written.
    await ManufacturingOrder.updateOne({ _id: mo._id }, { $set: { productionStatus: "material_reserved" } });
    const stockBefore = await Stock.countDocuments({ tenantId });
    const err: any = await updateProductionOrderViaRoute(plan.orderId, plan.body, { tenantId }).catch((e) => e);
    expect(err?.message).toMatch(/stage changed after the plan was checked/);
    expect(err?.isUncertain).toBeUndefined(); // a refusal before writing, so "Nothing was changed" is accurate
    const saved: any = await ManufacturingOrder.findById(mo._id).lean();
    expect(saved).toMatchObject({ productionStatus: "material_reserved", header: expect.objectContaining({ quantity: 7 }) });
    expect(await Stock.countDocuments({ tenantId })).toBe(stockBefore);
  });
});

describe("AI brain stabilization fixes", () => {
  const finUserId = new mongoose.Types.ObjectId().toString();
  const ledger = (name: string, code: string, extra: Record<string, unknown> = {}) => Account.create({
    tenantId, name, accountName: name, code, accountCode: code, internal_group: "asset", account_type: "asset_cash", isActive: true, status: "active", createdBy: finUserId, ...extra,
  });

  it("Command Center delete_ledger still finds a deactivated unused ledger; journal lines still refuse it", async () => {
    const { COMMAND_ACTIONS: actions } = await import("@/lib/ai/commandActions");
    await ledger("Stab Old Ledger", "9101", { isActive: false, status: "inactive" });
    await ledger("Stab Live Ledger", "9102");
    expect((await actions.delete_ledger.buildPreview({ name: "Stab Old Ledger" }, tenantId)).summary).toMatch(/PERMANENTLY DELETE the ledger "Stab Old Ledger"/);
    await expect(actions.create_journal_entry.buildPreview({ lines: [{ account: "Stab Old Ledger", debit: 10 }, { account: "Stab Live Ledger", credit: 10 }] }, tenantId))
      .rejects.toThrow(/Ledger "Stab Old Ledger" is inactive/);
    await expect(actions.create_journal_entry.buildPreview({ lines: [{ accountId: "not-an-id", debit: 10 }, { account: "Stab Live Ledger", credit: 10 }] }, tenantId))
      .rejects.toThrow(/Ledger not found/);
  });

  it("account_lookup combines name and category with AND", async () => {
    await ledger("Stab Axis Bank", "9201");
    await ledger("Stab Axis Charges", "9202", { internal_group: "expense", account_type: "expense" });
    await ledger("Stab Other Bank", "9203");
    const scope = { tenantId, userId: finUserId, role: "finance" };
    const res: any = await runReadTool("account_lookup", { name: "Stab Axis", category: "bank" }, scope);
    expect(res.rows.map((r: any) => r.name)).toEqual(["Stab Axis Bank"]);
  });

  it("Brain role lists match middleware: sub-roles are never session roles", async () => {
    const { moduleRoles } = await import("@/lib/ai/commandAccess");
    expect(moduleRoles("projects")).toEqual(["project", "admin", "master-admin"]);
    expect(moduleRoles("manufacturing")).toEqual(["manufacturing", "admin", "master-admin"]);
    const { toolSpecsFor } = await import("@/lib/ai/brain/catalogue");
    for (const role of ["project-member", "project-manager", "projects", "production-staff", "production-manager"]) {
      const names = (await toolSpecsFor({ tenantId, userId: finUserId, role })).map((t) => t.name);
      expect(names.some((n) => /project|manufactur|production|bom/.test(n))).toBe(false);
    }
  });

  it("Projects assistant route never returns raw exception text", async () => {
    h.auth.mockResolvedValue({ user: { tenantId, id: finUserId, role: "project" } });
    h.callModel.mockRejectedValueOnce(new Error("connect failed mongodb://admin:s3cret@db.internal"));
    const { POST } = await import("@/app/api/projects/ai-assistant/route");
    const res = await POST(new Request("http://internal/api/projects/ai-assistant", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "xyzzy show projects" }) }) as any);
    const body = JSON.stringify(await res.json());
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(body).not.toMatch(/s3cret|mongodb:\/\//);
  });
});

describe("AI brain Phase 6: Admin reads and writes", () => {
  const adminId = new mongoose.Types.ObjectId().toString();
  const otherAdminId = new mongoose.Types.ObjectId().toString();
  const ownerId = new mongoose.Types.ObjectId().toString();
  const staffId = new mongoose.Types.ObjectId().toString();
  const foreignUserId = new mongoose.Types.ObjectId().toString();
  const asAdmin = { role: "admin", module: "admin" as const, userId: adminId };
  const propose = async (name: string, args: Record<string, unknown>, opts: Parameters<typeof ask>[2] = asAdmin) => {
    const conv = randomUUID();
    h.callModel.mockResolvedValueOnce(modelCalls({ name, args }));
    return { conv, reply: (await ask("xyzzy admin request", conv, opts))?.message ?? "" };
  };

  beforeAll(async () => {
    const ActivityLog = (await import("@/models/admin/ActivityLog")).default;
    await User.create([
      { _id: adminId, tenantId, name: "Ada Admin", email: "ada.admin@brain.test", phone: "9876500041", role: "admin", userRole: "admin", password: "hashed_dummy_password" },
      { _id: otherAdminId, tenantId, name: "Second Admin", email: "second.admin@brain.test", phone: "9876500042", role: "admin", userRole: "admin", password: "hashed_dummy_password" },
      { _id: ownerId, tenantId, name: "Platform Owner", email: "owner@brain.test", phone: "9876500043", role: "master-admin", password: "hashed_dummy_password" },
      { _id: staffId, tenantId, name: "Ravi Staff", email: "ravi.staff@brain.test", phone: "9876500044", role: "sales", userRole: "sales-executive", password: "hashed_dummy_password" },
      { _id: foreignUserId, tenantId: otherTenant, name: "Ravi Staff", email: "ravi.other@brain.test", phone: "9876500045", role: "sales", userRole: "sales-executive", password: "hashed_dummy_password" },
    ]);
    await ActivityLog.create([
      { tenantId, userId: staffId, userName: "Ravi Staff", userEmail: "ravi.staff@brain.test", userRole: "sales", activity: "Logged in", ipAddress: "10.0.0.7", userAgent: "UA-secret" },
      { tenantId: otherTenant, userId: foreignUserId, userName: "Ravi Staff", userEmail: "ravi.other@brain.test", userRole: "sales", activity: "Foreign login" },
    ]);
  });
  beforeEach(() => { h.auth.mockResolvedValue({ user: { tenantId, id: adminId, role: "admin" } }); });

  it("admin_lookup returns users and the activity log without secrets, only from this workspace", async () => {
    const scope = { tenantId, userId: adminId, role: "admin" };
    const people: any = await runReadTool("admin_lookup", { entity: "user", name: "Ravi" }, scope);
    expect(people.rows).toHaveLength(1);
    expect(people.rows[0]).toMatchObject({ name: "Ravi Staff", email: "ravi.staff@brain.test", role: "sales", orgRole: "sales-executive" });
    const all = JSON.stringify(await runReadTool("admin_lookup", { entity: "user" }, scope));
    expect(all).not.toMatch(/hashed_dummy_password|98765000|ravi\.other/);

    const log = JSON.stringify(await runReadTool("admin_lookup", { entity: "activity" }, scope));
    expect(log).toContain("Logged in");
    expect(log).not.toMatch(/10\.0\.0\.7|UA-secret|Foreign login/);

    const { toolSpecsFor } = await import("@/lib/ai/brain/catalogue");
    for (const role of ["sales", "finance", "hr", "crm", "manufacturing", "project"]) {
      const names = (await toolSpecsFor({ tenantId, userId: staffId, role })).map((t) => t.name);
      expect(names.some((n) => ["admin_lookup", "create_admin_task", "update_admin_task", "update_user_role"].includes(n)), role).toBe(false);
    }
  });

  it("creates an admin task through the route with only allowlisted fields, audited, run once", async () => {
    const { conv, reply } = await propose("create_admin_task", { title: "Renew office lease", priority: "high", dueDate: "2026-12-01", assignee: "Ravi Staff", tenantId: otherTenant, aiGenerated: true, project: new mongoose.Types.ObjectId().toString() } as any);
    expect(reply).toMatch(/Create admin task "Renew office lease" \(priority high, due 2026-12-01, assigned to Ravi Staff\)/);
    const [first, second] = await Promise.allSettled([ask("confirm plan", conv, asAdmin), ask("confirm plan", conv, asAdmin)]);
    expect([first, second].some((r) => r.status === "fulfilled" && /^Done\./.test(r.value?.message ?? ""))).toBe(true);
    const tasks: any[] = await AdminTask.find({ title: "Renew office lease" }).lean();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ tenantId, priority: "high", status: "todo", assignmentType: "user" });
    expect(String(tasks[0].assignee)).toBe(staffId); // this workspace's Ravi, never the other workspace's
    expect(tasks[0].aiGenerated).not.toBe(true);
    expect(tasks[0].project).toBeUndefined();
    expect(await CrmAuditLog.countDocuments({ tenantId, record_type: "AdminTask", action: "created" })).toBe(1);

    const cancelled = await propose("create_admin_task", { title: "Never created" });
    expect((await ask("cancel plan", cancelled.conv, asAdmin))?.message).toBe("Plan cancelled. Nothing was changed.");
    expect(await AdminTask.countDocuments({ title: "Never created" })).toBe(0);
  });

  it("updates an admin task with a before/after diff; other workspaces' tasks are not found", async () => {
    const task = await AdminTask.create({ tenantId, title: "Quarterly audit prep", status: "todo", priority: "medium" });
    await AdminTask.create({ tenantId: otherTenant, title: "Foreign task", status: "todo" });
    const { conv, reply } = await propose("update_admin_task", { task: "Quarterly audit prep", status: "in progress", priority: "urgent" });
    expect(reply).toMatch(/priority: medium → urgent; status: todo → in_progress/);
    expect((await ask("confirm plan", conv, asAdmin))?.message).toMatch(/^Done\./);
    expect(await AdminTask.findById(task._id).lean()).toMatchObject({ status: "in_progress", priority: "urgent", title: "Quarterly audit prep" });
    expect(await CrmAuditLog.countDocuments({ tenantId, record_type: "AdminTask", action: "updated", record_id: task._id })).toBe(1);

    expect((await propose("update_admin_task", { task: "Foreign task", status: "done" })).reply).toMatch(/No task "Foreign task" was found in your workspace/);
    expect((await propose("update_admin_task", { task: "Quarterly audit prep", status: "in_progress" })).reply).toMatch(/Nothing would change/);
  });
});

describe("AI brain completion batch A: races, stale proposals, leave balance, read audit", () => {
  const pmId = new mongoose.Types.ObjectId().toString();
  const hrId = new mongoose.Types.ObjectId().toString();
  const mfgId = new mongoose.Types.ObjectId().toString();
  const admId = new mongoose.Types.ObjectId().toString();
  const asPm = { role: "project", module: "projects" as const, userId: pmId };
  const asHrUser = { role: "hr", module: "hr" as const, userId: hrId };
  const asMfg = { role: "manufacturing", module: "manufacturing" as const, userId: mfgId };
  const asAdm = { role: "admin", module: "admin" as const, userId: admId };
  const propose = async (name: string, args: Record<string, unknown>, opts: Parameters<typeof ask>[2]) => {
    const conv = randomUUID();
    h.callModel.mockResolvedValueOnce(modelCalls({ name, args }));
    return { conv, reply: (await ask("xyzzy batch a request", conv, opts))?.message ?? "" };
  };
  const draft = (extra: Record<string, unknown> = {}) => ManufacturingOrder.create({
    tenantId, header: { name: `WH/MO/A-${randomUUID().slice(0, 6)}`, productId: new mongoose.Types.ObjectId(), quantity: 5 },
    productionStatus: "demand_forecast", status: "draft", ...extra,
  });

  beforeAll(async () => {
    await User.create([
      { _id: pmId, tenantId, name: "Batch PM", email: "batch.pm@brain.test", phone: "9876500061", role: "project", userRole: "project-manager", password: "hashed_dummy_password" },
      { _id: hrId, tenantId, name: "Batch HR", email: "batch.hr@brain.test", phone: "9876500062", role: "hr", userRole: "hr-manager", password: "hashed_dummy_password" },
      { _id: mfgId, tenantId, name: "Batch Mfg", email: "batch.mfg@brain.test", phone: "9876500063", role: "manufacturing", userRole: "production-manager", password: "hashed_dummy_password" },
      { _id: admId, tenantId, name: "Batch Admin", email: "batch.admin@brain.test", phone: "9876500064", role: "admin", userRole: "admin", password: "hashed_dummy_password" },
    ]);
  });

  it("route compare-and-set: a Brain cancel loses to a person firming the order; UI calls without the field are unchanged", async () => {
    h.auth.mockResolvedValue({ user: { tenantId, id: mfgId, role: "manufacturing" } });
    const { productionOrderUpdatePlan } = await import("@/lib/ai/commandActions");
    const { updateProductionOrderViaRoute } = await import("@/lib/ai/brain/routeAdapter");
    const mo = await draft();
    const plan = await productionOrderUpdatePlan({ order: mo.header.name, stage: "cancelled" }, tenantId);
    await ManufacturingOrder.updateOne({ _id: mo._id }, { $set: { productionStatus: "production_order" } }); // a person firms it
    const err: any = await updateProductionOrderViaRoute(plan.orderId, plan.body, { tenantId }).catch((e) => e);
    expect(err?.message).toMatch(/stage changed after the plan was checked/);
    expect(err?.isUncertain).toBeUndefined();
    expect(await ManufacturingOrder.findById(mo._id).lean()).toMatchObject({ productionStatus: "production_order", status: "draft" });

    // Existing callers (no expectedProductionStatus) behave as before, including the stored body (no stray field).
    const { PATCH } = await import("@/app/api/inventory/operations/manufacturing/[id]/route");
    const res = await PATCH(new Request("http://internal/x", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ "miscellaneous.notes": "UI edit" }) }) as any, { params: Promise.resolve({ id: String(mo._id) }) });
    expect(res.status).toBe(200);
    const saved: any = await ManufacturingOrder.findById(mo._id).lean();
    expect(saved.miscellaneous.notes).toBe("UI edit");
    expect(saved.expectedProductionStatus).toBeUndefined();
  });

  it("refuses a confirmed plan when someone edited the shown fields after the preview (project, task, production order)", async () => {
    h.auth.mockResolvedValue({ user: { tenantId, id: pmId, role: "project", userRole: "project-manager" } });
    const project = await Project.create({ tenantId, name: "Stale Check Project", status: "active", progress: 10, ownerId: pmId, createdBy: pmId });
    const p1 = await propose("update_project", { project: "Stale Check Project", progress: 35 }, asPm);
    expect(p1.reply).toMatch(/Progress: 10% → 35%/);
    await Project.updateOne({ _id: project._id }, { $set: { progress: 50 } }); // someone else
    expect((await ask("confirm plan", p1.conv, asPm))?.message).toMatch(/^Nothing was changed[\s\S]*changed by someone else after this plan was shown \(progress\)/);
    expect((await Project.findById(project._id).lean<any>()).progress).toBe(50);
    // Unrelated edits don't block: a description change by someone else, then progress still applies.
    const p2 = await propose("update_project", { project: "Stale Check Project", progress: 60 }, asPm);
    await Project.updateOne({ _id: project._id }, { $set: { description: "edited elsewhere" } });
    expect((await ask("confirm plan", p2.conv, asPm))?.message).toMatch(/^Done\./);
    expect(await Project.findById(project._id).lean()).toMatchObject({ progress: 60, description: "edited elsewhere" });

    h.auth.mockResolvedValue({ user: { tenantId, id: admId, role: "admin" } });
    const task = await AdminTask.create({ tenantId, title: "Stale Task", status: "todo", priority: "low" });
    const t1 = await propose("update_admin_task", { task: "Stale Task", priority: "high" }, asAdm);
    await AdminTask.updateOne({ _id: task._id }, { $set: { priority: "urgent" } });
    expect((await ask("confirm plan", t1.conv, asAdm))?.message).toMatch(/^Nothing was changed[\s\S]*changed by someone else[\s\S]*priority/);
    expect((await AdminTask.findById(task._id).lean<any>()).priority).toBe("urgent");

    h.auth.mockResolvedValue({ user: { tenantId, id: mfgId, role: "manufacturing" } });
    const mo = await draft();
    const m1 = await propose("update_production_order", { order: mo.header.name, scheduledDate: "2026-12-20" }, asMfg);
    await ManufacturingOrder.updateOne({ _id: mo._id }, { $set: { "header.scheduledDate": new Date("2026-12-24") } });
    expect((await ask("confirm plan", m1.conv, asMfg))?.message).toMatch(/^Nothing was changed[\s\S]*header\.scheduledDate/);
    expect((await ManufacturingOrder.findById(mo._id).lean<any>()).header.scheduledDate.toISOString().slice(0, 10)).toBe("2026-12-24");
  });

  it("leave requests count days already requested in pending requests and refuse overlapping dates", async () => {
    h.auth.mockResolvedValue({ user: { tenantId, id: hrId, role: "hr" } });
    const emp = await Employee.create({
      tenantId, employeeCode: "EMP-BAL-1", firstName: "Meera", lastName: "Balance", email: "meera.balance@aupulens.test", phone: "9876512345",
      designation: "Analyst", dateOfJoining: new Date("2024-01-15"), employmentType: "full-time", lifecycleStatus: "active", status: "active",
      leaveBalance: { casual: 5, sick: 5, earned: 5, unpaid: 0 }, createdBy: hrId,
    });
    await LeaveRequest.create({ tenantId, employeeId: emp._id, leaveType: "casual", startDate: new Date("2026-11-02"), endDate: new Date("2026-11-04"), totalDays: 3, reason: "Earlier request", status: "pending" });
    const tooMany = await propose("create_leave_request", { employee: "EMP-BAL-1", leaveType: "casual", startDate: "2026-11-16", endDate: "2026-11-18", reason: "Family function" }, asHrUser);
    expect(tooMany.reply).toMatch(/Insufficient casual leave balance[\s\S]*Available: 2 day\(s\) \(5 balance − 3 already requested in pending requests\), Requested: 3 day\(s\)/);
    const ok = await propose("create_leave_request", { employee: "EMP-BAL-1", leaveType: "casual", startDate: "2026-11-16", endDate: "2026-11-17", reason: "Family function" }, asHrUser);
    expect(ok.reply).toMatch(/2 day\(s\) of casual leave/);
    const overlap = await propose("create_leave_request", { employee: "EMP-BAL-1", leaveType: "sick", startDate: "2026-11-03", reason: "Fever recovery" }, asHrUser);
    expect(overlap.reply).toMatch(/already has pending casual leave from 2026-11-02 to 2026-11-04, which overlaps these dates/);
    expect(await LeaveRequest.countDocuments({ tenantId, employeeId: emp._id })).toBe(1);
  });

  it("finds people by full name across first/last-name fields (pilot finding), without widening single-word or foreign results", async () => {
    const scope = { tenantId, userId: hrId, role: "hr" };
    const one: any = await runReadTool("employee_lookup", { query: "Meera Balance" }, scope);
    expect(one.rows.map((r: any) => r.employeeCode ?? r.code)).toContain("EMP-BAL-1");
    const generic: any = await runReadTool("hr_lookup", { entity: "employee", name: "Meera Balance" }, scope);
    expect(generic.rows).toHaveLength(1);
    expect((await runReadTool("hr_lookup", { entity: "employee", name: "Meera Nobody" }, scope) as any).rows).toHaveLength(0);
    expect((await runReadTool("hr_lookup", { entity: "employee", name: "Meera Balance" }, { ...scope, tenantId: otherTenant }) as any).rows ?? []).toHaveLength(0);
  });

  it("audits HR, Finance and Admin reads without names or values; other modules' reads are not logged", async () => {
    const before = await CrmAuditLog.countDocuments({ tenantId, record_type: "BrainRead" });
    const emp: any = await Employee.findOne({ tenantId, employeeCode: "EMP-BAL-1" }).lean();
    const res: any = await runReadTool("hr_lookup", { entity: "employee", name: "EMP-BAL-1" }, { tenantId, userId: hrId, role: "hr" });
    expect(res.rows).toHaveLength(1);
    const entry: any = await CrmAuditLog.findOne({ tenantId, record_type: "BrainRead", field_name: "hr_lookup" }).sort({ timestamp: -1 }).lean();
    expect(entry).toMatchObject({ action: "view", new_value: "employee; list; 1 record(s)" });
    expect(String(entry.record_id)).toBe(String(emp._id));
    expect(String(entry.user_id)).toBe(hrId);
    expect(JSON.stringify(entry)).not.toMatch(/Meera|Balance/);

    await runReadTool("admin_lookup", { entity: "user" }, { tenantId, userId: admId, role: "admin" });
    await runReadTool("account_lookup", { name: "nothing-matches-this" }, { tenantId, userId: admId, role: "admin" });
    await runReadTool("project_lookup", { entity: "project" }, { tenantId, userId: pmId, role: "project" });
    const after: any[] = await CrmAuditLog.find({ tenantId, record_type: "BrainRead" }).lean();
    expect(after.length - before).toBe(3); // hr, admin, finance; projects not logged
    expect(after.map((e) => e.field_name)).not.toContain("project_lookup");
  });
});

describe("AI brain completion batch B: Projects assistant route and confirmation ownership", () => {
  const pm2 = new mongoose.Types.ObjectId().toString();
  const other = new mongoose.Types.ObjectId().toString();
  const post = async (body: Record<string, unknown>) => {
    const { POST } = await import("@/app/api/projects/ai-assistant/route");
    const res = await POST(new Request("http://internal/api/projects/ai-assistant", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) as any);
    return { status: res.status, data: await res.json() };
  };

  beforeAll(async () => {
    await User.create([
      { _id: pm2, tenantId, name: "Route PM", email: "route.pm@brain.test", phone: "9876500071", role: "project", userRole: "project-manager", password: "hashed_dummy_password" },
      { _id: other, tenantId, name: "Other PM", email: "other.pm@brain.test", phone: "9876500072", role: "project", userRole: "project-manager", password: "hashed_dummy_password" },
    ]);
  });

  it("answers the shared sidebar's request shape with response, plan buttons and a conversation id; only the planner can confirm", async () => {
    h.auth.mockResolvedValue({ user: { tenantId, id: pm2, role: "project" } });
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_project", args: { name: "Sidebar Project", status: "planning" } }));
    const first = await post({ message: "xyzzy create a project", requestId: randomUUID() });
    expect(first.status).toBe(200);
    expect(first.data.response).toMatch(/Sidebar Project/);
    expect(first.data.actions?.map((a: any) => a.value)).toEqual(expect.arrayContaining(["confirm plan", "cancel plan"]));
    expect(typeof first.data.conversationId).toBe("string");

    // Another user in the same workspace sends "confirm plan" on that conversation: nothing runs.
    h.auth.mockResolvedValue({ user: { tenantId, id: other, role: "project" } });
    const stranger = await post({ message: "confirm plan", conversationId: first.data.conversationId });
    // Refused either by the conversation's owner check (thread isolation) or by the plan filter (tenant + user).
    expect(String(stranger.data.response ?? stranger.data.message)).not.toMatch(/^Done/);
    expect(await Project.countDocuments({ tenantId, name: "Sidebar Project" })).toBe(0);

    h.auth.mockResolvedValue({ user: { tenantId, id: pm2, role: "project" } });
    const done = await post({ message: "confirm plan", conversationId: first.data.conversationId });
    expect(done.data.response).toMatch(/^Done\./);
    expect(await Project.countDocuments({ tenantId, name: "Sidebar Project" })).toBe(1);
  });

  it("gives a session without a role no project access, and a readable reply while the Brain is off", async () => {
    h.auth.mockResolvedValue({ user: { tenantId, id: pm2 } });
    h.callModel.mockResolvedValueOnce(modelCalls({ name: "create_project", args: { name: "Roleless Project" } }));
    await post({ message: "xyzzy create a project" }).catch(() => undefined);
    expect(await Project.countDocuments({ tenantId, name: "Roleless Project" })).toBe(0);

    delete process.env.AI_BRAIN_ENABLED;
    h.auth.mockResolvedValue({ user: { tenantId, id: pm2, role: "project" } });
    const off = await post({ message: "show my projects" });
    expect(off.status).toBe(403);
    expect(off.data).toMatchObject({ handled: true, message: expect.stringMatching(/isn't enabled for Projects/) });
  });
});
