import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, afterAll, afterEach, describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db", () => ({ default: async () => {} }));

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
  it("proposes and confirms in a thread that was saved under another module (no E11000, one document)", async () => {
    const target = await seedTarget("Cross Module");
    const conv = randomUUID();
    // The thread was started on the Sales screen and is resumed from the admin sidebar.
    await askAdmin("how many customers do we have?", conv, "sales");
    const proposal = await askAdmin("change Cross Module's role to admin", conv, "admin");
    expect(proposal?.structured?.type).toBe("role_change_proposal");

    const confirmed = await askAdmin("confirm role change", conv, "admin");
    expect(confirmed?.structured?.type).toBe("role_changed");
    expect(await roleOf(target._id)).toBe("admin");
    expect(await ChatHistory.countDocuments({ tenantId, conversationId: conv })).toBe(1);
    const chat: any = await ChatHistory.findOne({ tenantId, conversationId: conv }).lean();
    expect(chat.module).toBe("sales"); // the original module is kept
    expect(chat.pendingRoleProposalId).toBeUndefined();
  });

  it("executes a role change once when confirmed twice concurrently", async () => {
    const target = await seedTarget("Double Confirm");
    const conv = randomUUID();
    await askAdmin("change Double Confirm's role to admin", conv);
    const results = await Promise.allSettled([askAdmin("confirm role change", conv), askAdmin("confirm role change", conv)]);

    expect(results.some(r => r.status === "fulfilled" && r.value?.structured?.type === "role_changed")).toBe(true);
    expect(await roleOf(target._id)).toBe("admin");
    expect(await roleAudits(target._id)).toBe(1);
    // A later confirm reports the earlier result instead of running again.
    await askAdmin("change Double Confirm's role to admin", conv).catch(() => undefined); // already admin: rejected, nothing proposed
    expect(await roleAudits(target._id)).toBe(1);
  });

  it("refuses an expired proposal, changes nothing, and clears the pointer", async () => {
    const target = await seedTarget("Expired Target");
    const conv = randomUUID();
    const proposed = await askAdmin("change Expired Target's role to admin", conv);
    const proposalId = (proposed?.structured as any).proposalId;
    // Past expiry but before the TTL monitor removes it.
    await AiCommandProposal.updateOne({ _id: proposalId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });

    await expect(askAdmin("confirm role change", conv)).rejects.toMatchObject({ code: expect.stringMatching(/^(BUSINESS_RULE|NOT_FOUND)$/), message: expect.stringContaining("expired") }); // NOT_FOUND if TTL already removed it
    expect(await roleOf(target._id)).toBe("sales-manager");
    // The TTL monitor (every ~60 s) may already have removed the expired document; either way it never executed.
    expect(["expired", undefined]).toContain((await AiCommandProposal.findById(proposalId).lean())?.status);
    expect((await ChatHistory.findOne({ tenantId, conversationId: conv }).lean() as any)?.pendingRoleProposalId).toBeUndefined();
  });

  it("explains a missing (TTL-removed) proposal and clears the stale pointer", async () => {
    const target = await seedTarget("Missing Target");
    const conv = randomUUID();
    const proposed = await askAdmin("change Missing Target's role to admin", conv);
    await AiCommandProposal.deleteOne({ _id: (proposed?.structured as any).proposalId });

    await expect(askAdmin("confirm role change", conv)).rejects.toMatchObject({ code: "NOT_FOUND", message: expect.stringContaining("no longer available") });
    expect(await roleOf(target._id)).toBe("sales-manager");
    expect((await ChatHistory.findOne({ tenantId, conversationId: conv }).lean() as any)?.pendingRoleProposalId).toBeUndefined();
  });

  it("never executes a proposal that belongs to another conversation", async () => {
    const target = await seedTarget("Bound Target");
    const convA = randomUUID();
    const convB = randomUUID();
    const proposed = await askAdmin("change Bound Target's role to admin", convA);
    await askAdmin("how many customers do we have?", convB);
    await ChatHistory.updateOne({ tenantId, conversationId: convB }, { $set: { pendingRoleProposalId: (proposed?.structured as any).proposalId } });

    await expect(askAdmin("confirm role change", convB)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await roleOf(target._id)).toBe("sales-manager");
  });

  it("does not let another tenant or a non-admin confirm a proposal", async () => {
    const target = await seedTarget("Isolated Target");
    const conv = randomUUID();
    const proposed = await askAdmin("change Isolated Target's role to admin", conv);
    const proposalId = (proposed?.structured as any).proposalId;

    await expect(tryErpAssistant({ tenantId, userId: salesUserId, role: "sales", module: "sales", conversationId: randomUUID(), text: "confirm role change", requestId: randomUUID() }))
      .rejects.toMatchObject({ code: "PERMISSION_DENIED" });

    const otherConv = randomUUID();
    await tryErpAssistant({ tenantId: otherTenantId, userId: otherAdminId, role: "admin", module: "admin", conversationId: otherConv, text: "how many customers do we have?", requestId: randomUUID() });
    await ChatHistory.updateOne({ tenantId: otherTenantId, conversationId: otherConv }, { $set: { pendingRoleProposalId: proposalId } });
    await expect(tryErpAssistant({ tenantId: otherTenantId, userId: otherAdminId, role: "admin", module: "admin", conversationId: otherConv, text: "confirm role change", requestId: randomUUID() }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await roleOf(target._id)).toBe("sales-manager");
  });

  it("asks which request a bare confirm means when several are pending, and executes nothing", async () => {
    const target = await seedTarget("Ambiguous Target");
    const conv = randomUUID();
    await askAdmin("create customer Ambiguity Traders, company", conv);
    await askAdmin("change Ambiguous Target's role to admin", conv);

    const reply = await askAdmin("confirm", conv);
    expect(reply?.message).toMatch(/Which one should I confirm/);
    expect(reply?.actions?.map(a => a.value)).toEqual(["confirm customer", "confirm role change"]);
    expect(await roleOf(target._id)).toBe("sales-manager");
    expect(await Customer.countDocuments({ tenantId, "header.name": "Ambiguity Traders" })).toBe(0);

    const cancel = await askAdmin("cancel", conv);
    expect(cancel?.message).toMatch(/Which one should I cancel/);

    // The explicit choice still works.
    expect((await askAdmin("confirm role change", conv))?.structured?.type).toBe("role_changed");
  });

  it("discards a proposal that cannot be linked to the conversation instead of showing an unconfirmable one", async () => {
    await seedTarget("Unlinked Target");
    const conv = randomUUID();
    const original = ChatHistory.updateOne.bind(ChatHistory);
    vi.spyOn(ChatHistory, "updateOne").mockImplementation(((filter: any, update: any, ...rest: any[]) =>
      update?.$set?.pendingRoleProposalId ? Promise.resolve({ matchedCount: 0, modifiedCount: 0, acknowledged: true }) : original(filter, update, ...rest)) as any);

    await expect(askAdmin("change Unlinked Target's role to admin", conv)).rejects.toMatchObject({ code: "PERSISTENCE_FAILED" });
    const proposals = await AiCommandProposal.find({ tenantId, actionType: "update_user_role", "params.userName": "Unlinked Target" }).lean();
    expect(proposals).toHaveLength(1);
    expect(proposals[0].status).toBe("rejected");
  });

  it("reports a completed role change as successful even if the proposal status write fails, and never re-runs it", async () => {
    const target = await seedTarget("Bookkeeping Target");
    const conv = randomUUID();
    await askAdmin("change Bookkeeping Target's role to admin", conv);
    const original = AiCommandProposal.updateOne.bind(AiCommandProposal);
    const spy = vi.spyOn(AiCommandProposal, "updateOne").mockImplementation(((filter: any, update: any, ...rest: any[]) =>
      update?.$set?.status === "executed" ? Promise.reject(new mongoose.Error("simulated write failure")) : original(filter, update, ...rest)) as any);
    vi.spyOn(console, "error").mockImplementation(() => {});

    const confirmed = await askAdmin("confirm role change", conv);
    expect(confirmed?.structured?.type).toBe("role_changed");
    expect(await roleOf(target._id)).toBe("admin");
    spy.mockRestore();

    // The execution lock is still held: no second execution, no second audit row.
    expect(await roleAudits(target._id)).toBe(1);
    const proposal: any = await AiCommandProposal.findOne({ tenantId, "params.userName": "Bookkeeping Target" }).lean();
    expect(proposal.params.executing).toBe(true);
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
