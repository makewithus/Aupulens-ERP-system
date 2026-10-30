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
  resolveEntitlements: async (tenantId: string) => ({ source: "plan", planKey: "enterprise", modules: ["sales", "crm", "finance", "admin"], limits: {}, featureFlags: { ai_brain: !tenantId.startsWith("noflag") } }),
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
import Payment from "@/models/sales/Payment";

const mongoPort = process.env.QA_DISPOSABLE_MONGO_PORT || "27183";
const mongoUri = `mongodb://127.0.0.1:${mongoPort}/aupulens_test_brain_${randomUUID().replaceAll("-", "")}`;
const tenantId = `brain-${randomUUID()}`;
const noFlagTenant = `noflag-${randomUUID()}`;
const otherTenant = `brain-other-${randomUUID()}`;
const salesUserId = new mongoose.Types.ObjectId().toString();

const ask = (text: string, conversationId: string, opts: { role?: string; tenant?: string; userId?: string; module?: "sales" | "finance" | "admin" } = {}) =>
  tryErpAssistant({ tenantId: opts.tenant ?? tenantId, userId: opts.userId ?? salesUserId, role: opts.role ?? "sales", module: opts.module ?? "sales", conversationId, text, requestId: randomUUID() });
const modelCalls = (...calls: { name: string; args: Record<string, unknown> }[]) => ({ gated: false, text: "", toolCalls: calls });
const modelText = (text: string) => ({ gated: false, text });

beforeAll(async () => {
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 5000 });
  await Promise.all([Customer.init(), SalesInvoice.init(), CrmTask.init(), CrmLead.init(), CrmAuditLog.init(), AiCommandProposal.init(), ChatHistory.init(), Organization.init(), User.init()]);
  for (const t of [tenantId, noFlagTenant, otherTenant]) await Organization.create({ name: `Org ${t}`, subdomain: t, ownerUserId: salesUserId, tier: "enterprise", subscriptionStatus: "active" });
  await User.create({ _id: salesUserId, tenantId, name: "Brain Sales", email: "sales@brain.test", phone: "9876500001", role: "sales", userRole: "sales-executive", password: "hashed_dummy_password" });
});
beforeEach(() => { process.env.AI_BRAIN_ENABLED = "true"; h.callModel.mockReset(); });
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
    await expect(ask("confirm plan", conv)).rejects.toMatchObject({ code: "MISSING_FIELD" });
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
    await expect(ask("confirm plan", conv2)).rejects.toMatchObject({ code: expect.stringMatching(/^(BUSINESS_RULE|MISSING_FIELD)$/) }); // MISSING_FIELD if TTL already removed it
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
    await expect(ask("confirm plan", conv, { tenant: otherTenant })).rejects.toThrow();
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
    const all = ["create_customer", "create_invoice", "create_lead", "create_task", "crm_lookup", "erp_query", "get_customer", "sales_lookup", "search", "update_customer", "update_lead_status"];
    for (const [role, expected] of [
      ["admin", all],
      ["sales", all],
      ["crm", ["create_lead", "create_task", "crm_lookup", "search", "update_lead_status"]],
      ["finance", ["search"]],
      ["hr", ["search"]],
      ["unknown-role", ["search"]],
    ] as const) {
      const names = (await toolSpecsFor({ tenantId, userId: salesUserId, role })).map((t) => t.name).sort();
      expect(names, role).toEqual([...expected].sort());
    }
    // End to end: the model itself is only handed the permitted tools.
    h.callModel.mockResolvedValueOnce(modelText("ok"));
    await ask("xyzzy brain tool listing", randomUUID(), { role: "finance", module: "finance" });
    expect((h.callModel.mock.calls[0][4].tools as { name: string }[]).map((t) => t.name)).toEqual(["search"]);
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
    for (const banned of ["delete_lead", "delete_ledger", "update_user_role", "create_journal_entry"]) expect(WRITE_TOOLS[banned]).toBeUndefined();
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
    expect((h.callModel.mock.calls[0][4].tools as { name: string }[]).map((t) => t.name).sort()).toEqual(["create_lead", "create_task", "crm_lookup", "search", "update_lead_status"]);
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
