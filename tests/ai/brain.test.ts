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
  resolveEntitlements: async (tenantId: string) => ({ source: "plan", planKey: "enterprise", modules: ["sales", "crm", "finance", "admin", "inventory"], limits: {}, featureFlags: { ai_brain: !tenantId.startsWith("noflag") } }),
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
import { getOnHandQuantity } from "@/lib/inventory/stockGuard";

const mongoPort = process.env.QA_DISPOSABLE_MONGO_PORT || "27183";
const mongoUri = `mongodb://127.0.0.1:${mongoPort}/aupulens_test_brain_${randomUUID().replaceAll("-", "")}`;
const tenantId = `brain-${randomUUID()}`;
const noFlagTenant = `noflag-${randomUUID()}`;
const otherTenant = `brain-other-${randomUUID()}`;
const salesUserId = new mongoose.Types.ObjectId().toString();

const ask = (text: string, conversationId: string, opts: { role?: string; tenant?: string; userId?: string; module?: "sales" | "finance" | "admin" | "inventory" | "crm"; brainOnly?: boolean } = {}) =>
  tryErpAssistant({ tenantId: opts.tenant ?? tenantId, userId: opts.userId ?? salesUserId, role: opts.role ?? "sales", module: opts.module ?? "sales", conversationId, text, requestId: randomUUID(), brainOnly: opts.brainOnly ?? (opts.module === "crm" || opts.module === "inventory") });
const modelCalls = (...calls: { name: string; args: Record<string, unknown> }[]) => ({ gated: false, text: "", toolCalls: calls });
const modelText = (text: string) => ({ gated: false, text });

beforeAll(async () => {
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 5000 });
  await Promise.all([Customer.init(), SalesInvoice.init(), CrmTask.init(), CrmLead.init(), CrmAuditLog.init(), AiCommandProposal.init(), ChatHistory.init(), Organization.init(), User.init(), Account.init(), JournalEntry.init()]);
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
    for (const [role, expected] of [
      ["admin", [...all, "inventory_lookup", "stock_level", ...financeTools, "create_goods_receipt", "create_stock_adjustment"]],
      ["sales", all],
      ["crm", ["create_account", "create_contact", "create_lead", "create_opportunity", "create_task", "crm_lookup", "search", "update_lead_status"]],
      ["finance", [...financeTools, "search"]],
      ["inventory", ["create_goods_receipt", "create_stock_adjustment", "inventory_lookup", "search", "stock_level"]],
      ["hr", ["search"]],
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
