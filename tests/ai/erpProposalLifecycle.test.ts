import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, afterAll, afterEach, describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db", () => ({ default: async () => {} }));
vi.mock("@/lib/ai/brain/catalogue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai/brain/catalogue")>();
  return { ...actual, isBrainEnabled: vi.fn(async () => false) };
});

import User from "@/models/auth/User";
import Customer from "@/models/sales/Customer";
import AiCommandProposal from "@/models/ai/AiCommandProposal";
import CrmAuditLog from "@/models/crm/CrmAuditLog";
import Organization from "@/models/admin/Organization";
import ChatHistory from "@/models/ai/ChatHistory";
import { seedPlans } from "@/lib/platform/entitlements/planCatalog";
import { invalidateEntitlementsCache } from "@/lib/platform/entitlements/resolve";
import { tryErpAssistant } from "@/lib/ai/erpAssistant";

/** Proposal persistence and confirmation lifecycle (Phase 1): cross-module threads, duplicate/expired/missing
 * proposals, ambiguous confirmations, and persistence failures before and after execution. */
const mongoPort = process.env.QA_DISPOSABLE_MONGO_PORT || "27183";
const mongoUri = `mongodb://127.0.0.1:${mongoPort}/aupulens_test_lifecycle_${randomUUID().replaceAll("-", "")}`;

const tenantId = `life-${randomUUID()}`;
const otherTenantId = `life-other-${randomUUID()}`;
const adminUserId = new mongoose.Types.ObjectId().toString();
const otherAdminId = new mongoose.Types.ObjectId().toString();
const salesUserId = new mongoose.Types.ObjectId().toString();

const askAdmin = (text: string, conversationId: string, module: "admin" | "sales" = "admin") =>
  tryErpAssistant({ tenantId, userId: adminUserId, role: "admin", module, conversationId, text, requestId: randomUUID() });

async function seedTarget(name: string) {
  const email = `${name.toLowerCase().replace(/\s+/g, ".")}@lifecycle.test`;
  return User.create({ tenantId, name, email, phone: "9876500000", role: "sales", userRole: "sales-manager", password: "hashed_dummy_password" });
}
const roleOf = async (id: unknown) => (await User.findById(id).lean())?.userRole;
const roleAudits = (id: unknown) => CrmAuditLog.countDocuments({ tenantId, record_type: "User", record_id: id });

beforeAll(async () => {
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 5000 });
  await Promise.all([User.init(), Customer.init(), AiCommandProposal.init(), CrmAuditLog.init(), Organization.init(), ChatHistory.init()]);
  await seedPlans();
  for (const t of [tenantId, otherTenantId]) {
    await Organization.create({ name: `Org ${t}`, subdomain: t, ownerUserId: adminUserId, tier: "enterprise", subscriptionStatus: "active" });
    invalidateEntitlementsCache(t);
  }
  await User.create([
    { _id: adminUserId, tenantId, name: "Life Admin", email: "admin@lifecycle.test", phone: "9876500001", role: "admin", userRole: "admin", password: "hashed_dummy_password" },
    { _id: otherAdminId, tenantId: otherTenantId, name: "Other Admin", email: "admin@other.test", phone: "9876500002", role: "admin", userRole: "admin", password: "hashed_dummy_password" },
    { _id: salesUserId, tenantId, name: "Life Sales", email: "sales@lifecycle.test", phone: "9876500003", role: "sales", userRole: "sales-executive", password: "hashed_dummy_password" },
  ]);
});

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

describe("proposal lifecycle", () => {
  // Owner decision (Nov 2026): role changes are refused through the AI (B07). The proposal lifecycle is still covered
  // by the customer draft/update tests below; these pin down that no role path can propose or execute anything.
  const ROLE_REFUSAL = /Changing user roles isn't allowed through the AI assistant\. Nothing was changed\./;

  it("refuses a role-change request in any phrasing, for any user or workspace, and proposes nothing", async () => {
    const target = await seedTarget("Refused Target");
    for (const text of ["change Refused Target's role to admin", "promote Refused Target to admin", "change the role of user Refused Target from sales to admin"]) {
      expect((await askAdmin(text, randomUUID()))?.message).toMatch(ROLE_REFUSAL);
    }
    expect((await tryErpAssistant({ tenantId, userId: salesUserId, role: "sales", module: "sales", conversationId: randomUUID(), text: "change Refused Target's role to admin", requestId: randomUUID() }))?.message).toMatch(ROLE_REFUSAL);
    expect((await tryErpAssistant({ tenantId: otherTenantId, userId: otherAdminId, role: "admin", module: "admin", conversationId: randomUUID(), text: "change Refused Target's role to admin", requestId: randomUUID() }))?.message).toMatch(ROLE_REFUSAL);
    expect(await AiCommandProposal.countDocuments({ actionType: "update_user_role" })).toBe(0);
    expect(await roleOf(target._id)).toBe("sales-manager");
    expect(await roleAudits(target._id)).toBe(0);
  });

  it("refuses a client-sent role toolQuery (direct API) without proposing or executing", async () => {
    const target = await seedTarget("ToolQuery Target");
    for (const toolQuery of [{ type: "role_change", userName: "ToolQuery Target", role: "admin" }, "role_confirm"]) {
      const reply = await tryErpAssistant({ tenantId, userId: adminUserId, role: "admin", module: "admin", conversationId: randomUUID(), text: "x", toolQuery, requestId: randomUUID() });
      expect(reply?.message).toMatch(ROLE_REFUSAL);
    }
    expect(await AiCommandProposal.countDocuments({ tenantId, actionType: "update_user_role" })).toBe(0);
    expect(await roleOf(target._id)).toBe("sales-manager");
  });

  it("never executes a role proposal left pending from before the change, whichever way it is confirmed", async () => {
    const target = await seedTarget("Stale Target");
    const conv = randomUUID();
    await askAdmin("how many customers do we have?", conv);
    const stale = await AiCommandProposal.create({
      tenantId, userId: adminUserId, module: "admin", actionType: "update_user_role", destructive: true,
      params: { userId: String(target._id), userName: "Stale Target", role: "admin", conversationId: conv },
      preview: {}, summary: "Change Stale Target's role to Admin", status: "proposed", expiresAt: new Date(Date.now() + 30 * 60 * 1000),
    });
    await ChatHistory.updateOne({ tenantId, conversationId: conv }, { $set: { pendingRoleProposalId: stale._id } });

    for (const text of ["confirm", "yes, confirm", "confirm role change"]) expect((await askAdmin(text, conv))?.message).toMatch(ROLE_REFUSAL);
    expect(await roleOf(target._id)).toBe("sales-manager");
    expect(await roleAudits(target._id)).toBe(0);
    expect((await AiCommandProposal.findById(stale._id).lean())?.status).toBe("proposed"); // never claimed or executed
  });

  // Generic lifecycle coverage restored with the customer flows (the removed role tests were its only vehicle).
  it("confirms a customer draft in a thread that was saved under another module (no E11000, one document)", async () => {
    const conv = randomUUID();
    // The thread was started on the Sales screen and is resumed from the admin sidebar.
    await askAdmin("how many customers do we have?", conv, "sales");
    await askAdmin("create customer Cross Module Traders, company", conv, "admin");
    await askAdmin("confirm customer", conv, "admin");
    expect(await Customer.countDocuments({ tenantId, "header.name": "Cross Module Traders" })).toBe(1);
    expect(await ChatHistory.countDocuments({ tenantId, conversationId: conv })).toBe(1);
    const chat: any = await ChatHistory.findOne({ tenantId, conversationId: conv }).lean();
    expect(chat.module).toBe("sales"); // the original module is kept
    expect(chat.pendingCustomerProposalId).toBeUndefined();
  });

  it("asks which request a bare confirm or cancel means when several are pending, and executes nothing", async () => {
    await Customer.create({ tenantId, createdBy: adminUserId, header: { name: "Ambiguity Existing", displayName: "Ambiguity Existing" }, contact_details: { email: "old@ambiguity.test", phone: "9876543210" } });
    const conv = randomUUID();
    await askAdmin("create customer Ambiguity Traders, company", conv);
    await askAdmin("change Ambiguity Existing's email to new@ambiguity.test", conv);

    const reply = await askAdmin("confirm", conv);
    expect(reply?.message).toMatch(/Which one should I confirm/);
    expect(reply?.actions?.map(a => a.value)).toEqual(["confirm customer", "confirm customer update"]);
    expect((await askAdmin("cancel", conv))?.message).toMatch(/Which one should I cancel/);
    expect(await Customer.countDocuments({ tenantId, "header.name": "Ambiguity Traders" })).toBe(0);
    expect((await Customer.findOne({ tenantId, "header.name": "Ambiguity Existing" }).lean() as any)?.contact_details?.email).toBe("old@ambiguity.test");
  });

  it("answers invoice questions during a pending customer draft and leaves the draft intact", async () => {
    const conv = randomUUID();
    const draft = await askAdmin("Create a customer named Kishore", conv);
    expect(draft?.structured).toMatchObject({ type: "customer_proposal", name: "Kishore", missingFields: ["type"] });
    const proposalId = (draft?.structured as any).proposalId;
    const before: any = await AiCommandProposal.findById(proposalId).lean();

    for (const text of ["How many invoices are there in total?", "Number of invoices", "What is the company name?"]) {
      const reply = await askAdmin(text, conv);
      expect(reply?.structured?.type).not.toBe("customer_proposal");
    }
    const after: any = await AiCommandProposal.findById(proposalId).lean();
    expect(after.params).toEqual(before.params);
    expect(after.status).toBe("proposed");

    // The draft resumes when the user supplies draft information.
    expect((await askAdmin("individual", conv))?.structured).toMatchObject({ type: "customer_proposal", name: "Kishore", isCompany: false, missingFields: [] });
    expect((await askAdmin("confirm customer", conv))?.structured?.type).toBe("customer_saved");
    expect(await Customer.countDocuments({ tenantId, "header.name": "Kishore", "header.is_company": false })).toBe(1);
  });

  it("refuses an expired customer draft without creating the customer", async () => {
    const conv = randomUUID();
    const draft = await askAdmin("create customer Late Draft Pvt Ltd, company", conv);
    await AiCommandProposal.updateOne({ _id: (draft?.structured as any).proposalId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });

    await expect(askAdmin("confirm customer", conv)).rejects.toMatchObject({ code: expect.stringMatching(/^(CONFIRMATION_EXPIRED|NOT_FOUND)$/), message: expect.stringContaining("expired") }); // NOT_FOUND if TTL already removed it
    expect(await Customer.countDocuments({ tenantId, "header.name": "Late Draft Pvt Ltd" })).toBe(0);
    expect((await ChatHistory.findOne({ tenantId, conversationId: conv }).lean() as any)?.pendingCustomerProposalId).toBeUndefined();
  });
});
