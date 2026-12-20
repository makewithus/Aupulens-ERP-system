import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, afterAll, afterEach, describe, it, expect, vi } from "vitest";

const commandAuth = vi.hoisted(() => vi.fn());
vi.mock("@/auth", () => ({ auth: commandAuth }));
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
import { COMMAND_ACTIONS, normalizeCustomerChanges } from "@/lib/ai/commandActions";
import { extractCustomerFieldUpdate, parseErpIntent } from "@/lib/ai/erpIntent";

/** update_customer end to end (Phase 3): resolve → validate → propose → confirm → CAS write → read-back → audit. */
const mongoPort = process.env.QA_DISPOSABLE_MONGO_PORT || "27183";
const mongoUri = `mongodb://127.0.0.1:${mongoPort}/aupulens_test_custupdate_${randomUUID().replaceAll("-", "")}`;

const tenantId = `cu-${randomUUID()}`;
const otherTenantId = `cu-other-${randomUUID()}`;
const salesUserId = new mongoose.Types.ObjectId().toString();
const financeUserId = new mongoose.Types.ObjectId().toString();
const demotedUserId = new mongoose.Types.ObjectId().toString();

const ask = (text: string, conversationId: string, userId = salesUserId, role = "sales") =>
  tryErpAssistant({ tenantId, userId, role, module: "sales", conversationId, text, requestId: randomUUID() });

async function seedCustomer(name: string, email?: string, tenant = tenantId) {
  return Customer.create({ tenantId: tenant, createdBy: salesUserId, header: { name, displayName: name }, contact_details: { email, phone: "9876543210" } });
}
const emailOf = async (id: unknown) => ((await Customer.findById(id).lean()) as any)?.contact_details?.email;
const audits = (id: unknown) => CrmAuditLog.find({ tenantId, record_type: "Customer", record_id: id }).lean();

beforeAll(async () => {
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 5000 });
  await Promise.all([User.init(), Customer.init(), AiCommandProposal.init(), CrmAuditLog.init(), Organization.init(), ChatHistory.init()]);
  await seedPlans();
  for (const t of [tenantId, otherTenantId]) {
    await Organization.create({ name: `Org ${t}`, subdomain: t, ownerUserId: salesUserId, tier: "enterprise", subscriptionStatus: "active" });
    invalidateEntitlementsCache(t);
  }
  await User.create([
    { _id: salesUserId, tenantId, name: "CU Sales", email: "sales@cu.test", phone: "9876500001", role: "sales", userRole: "sales-executive", password: "hashed_dummy_password" },
    { _id: financeUserId, tenantId, name: "CU Finance", email: "fin@cu.test", phone: "9876500002", role: "finance", userRole: "finance-manager", password: "hashed_dummy_password" },
    { _id: demotedUserId, tenantId, name: "CU Demoted", email: "demoted@cu.test", phone: "9876500003", role: "sales", userRole: "sales-executive", password: "hashed_dummy_password" },
  ]);
});

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

describe("parsing customer field updates", () => {
  it.each([
    ["Change Arun's email to arun@gmail.com", { customer: "Arun", field: "email", value: "arun@gmail.com" }],
    ["update the phone number of Arun Mehta to 9123456780", { customer: "Arun Mehta", field: "phone", value: "9123456780" }],
    ["set customer Acme Traders's gstin to 29ABCDE1234F1Z5", { customer: "Acme Traders", field: "gstin", value: "29ABCDE1234F1Z5" }],
    ["Mail for him is arun@gmail.com", { customer: null, field: "email", value: "arun@gmail.com" }],
  ])("%s", (text, expected) => expect(extractCustomerFieldUpdate(text)).toEqual(expected));
  it.each(["change Kishore's role to admin", "how many invoices are there?", "email is a@b.com"])("%s is not a customer field update", text =>
    expect((parseErpIntent(text) as any)?.type).not.toBe("customer_field_update"));
  it("a pronoun update during an open customer draft stays with the draft", () =>
    expect(parseErpIntent("Mail for him is arun@gmail.com", new Date(), { pendingCustomerProposalId: "d1" })).toBe("customer_update"));
  it("a named customer update during an open draft is an update of that customer, not the draft", () =>
    expect(parseErpIntent("Change Arun's email to arun@gmail.com", new Date(), { pendingCustomerProposalId: "d1" })).toMatchObject({ type: "customer_field_update", customer: "Arun" }));
  it.each([{ tenantId: "x" }, { createdBy: "x" }, { "header.name": "x" }, { email: "not-an-email" }, { phone: "12" }, { gstin: "BAD" }, {}])(
    "rejects unsafe or invalid changes %o", changes => expect(() => normalizeCustomerChanges(changes)).toThrow());
});

describe("update_customer through chat", () => {
  it("proposes, waits for confirmation, writes, verifies, audits and reports the persisted value", async () => {
    const c = await seedCustomer("Arun Mehta", "old@arun.test");
    const conv = randomUUID();
    const proposal = await ask("Change Arun Mehta's email to arun@gmail.com", conv);
    expect(proposal?.message).toContain('Update customer "Arun Mehta": email from old@arun.test to arun@gmail.com');
    expect(proposal?.actions?.map(a => a.value)).toEqual(["confirm customer update", "cancel customer update"]);
    expect(await emailOf(c._id)).toBe("old@arun.test"); // nothing written before confirmation

    const done = await ask("confirm customer update", conv);
    expect(done?.message).toBe('Updated customer "Arun Mehta": email is now arun@gmail.com (was old@arun.test). Verified in the database.');
    const saved: any = await Customer.findById(c._id).lean();
    expect(saved.contact_details.email).toBe("arun@gmail.com");
    expect(saved.tenantId).toBe(tenantId);
    expect(saved.contact_details.phone).toBe("9876543210"); // untouched
    const rows = await audits(c._id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: "updated", field_name: "contact_details.email", old_value: "old@arun.test", new_value: "arun@gmail.com", user_id: expect.anything() });
    expect((await AiCommandProposal.findOne({ tenantId, actionType: "update_customer", resultRef: String(c._id) }).lean())?.status).toBe("executed");
  });

  it("resolves 'him' to the customer the conversation is about, and asks when there is none", async () => {
    const c = await seedCustomer("Pronoun Prakash", "p@old.test");
    const conv = randomUUID();
    await ask("show customer Pronoun Prakash", conv);
    const proposal = await ask("Mail for him is prakash@new.test", conv);
    expect(proposal?.message).toContain('Update customer "Pronoun Prakash"');
    await ask("confirm", conv);
    expect(await emailOf(c._id)).toBe("prakash@new.test");

    const fresh = await ask("Mail for him is someone@new.test", randomUUID());
    expect(fresh?.message).toMatch(/Which customer's email should I change\?/);
    expect(await AiCommandProposal.countDocuments({ tenantId, actionType: "update_customer", "params.changes.email": "someone@new.test" })).toBe(0);
  });

  it("asks the user to choose between same-name customers and modifies nothing", async () => {
    const a = await seedCustomer("Twin Traders", "a@twin.test");
    const b = await seedCustomer("twin traders", "b@twin.test");
    await expect(ask("Change Twin Traders's email to new@twin.test", randomUUID())).rejects.toThrow(/multiple matching customers/i);
    expect([await emailOf(a._id), await emailOf(b._id)]).toEqual(["a@twin.test", "b@twin.test"]);
    expect(await AiCommandProposal.countDocuments({ tenantId, actionType: "update_customer", "params.changes.email": "new@twin.test" })).toBe(0);
  });

  it("rejects invalid values and roles without Sales access, creating no proposal", async () => {
    const c = await seedCustomer("Validation Vikas", "v@old.test");
    await expect(ask("Change Validation Vikas's email to not-an-email", randomUUID())).rejects.toThrow(/not a valid email/);
    await expect(ask("Change Validation Vikas's email to v@new.test", randomUUID(), financeUserId, "finance")).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(await emailOf(c._id)).toBe("v@old.test");
    expect(await AiCommandProposal.countDocuments({ tenantId, actionType: "update_customer", "params.customerId": String(c._id) })).toBe(0);
  });

  it("re-checks authorization at execution: a user demoted after proposing cannot apply the update", async () => {
    const c = await seedCustomer("Demotion Deepa", "d@old.test");
    const conv = randomUUID();
    await ask("Change Demotion Deepa's email to d@new.test", conv, demotedUserId);
    await User.updateOne({ _id: demotedUserId }, { $set: { role: "hr" } });
    await expect(ask("confirm customer update", conv, demotedUserId)).rejects.toMatchObject({ code: "ACTION_FAILED", message: expect.stringContaining("NOT applied") });
    expect(await emailOf(c._id)).toBe("d@old.test");
    expect(await audits(c._id)).toHaveLength(0);
    await User.updateOne({ _id: demotedUserId }, { $set: { role: "sales" } });
  });

  it("applies the update once when confirmed twice concurrently", async () => {
    const c = await seedCustomer("Double Dinesh", "dd@old.test");
    const conv = randomUUID();
    await ask("Change Double Dinesh's email to dd@new.test", conv);
    const results = await Promise.allSettled([ask("confirm customer update", conv), ask("confirm customer update", conv)]);
    expect(results.filter(r => r.status === "fulfilled" && /Verified in the database/.test(r.value?.message || ""))).toHaveLength(1);
    expect(await emailOf(c._id)).toBe("dd@new.test");
    expect(await audits(c._id)).toHaveLength(1);
    // Confirming again later never re-runs it.
    await expect(ask("confirm customer update", conv)).rejects.toMatchObject({ code: "MISSING_FIELD" });
    expect(await audits(c._id)).toHaveLength(1);
  });

  it("refuses an expired update and changes nothing", async () => {
    const c = await seedCustomer("Expiry Esha", "e@old.test");
    const conv = randomUUID();
    await ask("Change Expiry Esha's email to e@new.test", conv);
    await AiCommandProposal.updateOne({ tenantId, actionType: "update_customer", "params.customerId": String(c._id) }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    await expect(ask("confirm customer update", conv)).rejects.toMatchObject({ code: expect.stringMatching(/^(BUSINESS_RULE|NOT_FOUND)$/), message: expect.stringContaining("expired") });
    expect(await emailOf(c._id)).toBe("e@old.test");
  });

  it("does not overwrite an edit made after the proposal (compare-and-set)", async () => {
    const c = await seedCustomer("Race Rahul", "r@old.test");
    const conv = randomUUID();
    await ask("Change Race Rahul's email to r@ai.test", conv);
    await Customer.updateOne({ _id: c._id }, { $set: { "contact_details.email": "r@manual.test" } }); // someone edits in the UI
    await expect(ask("confirm customer update", conv)).rejects.toMatchObject({ code: "ACTION_FAILED", message: expect.stringContaining("changed by someone else") });
    expect(await emailOf(c._id)).toBe("r@manual.test");
    expect(await audits(c._id)).toHaveLength(0);
  });

  it("reports a failed write as NOT applied, then succeeds on retry", async () => {
    const c = await seedCustomer("Retry Ritu", "rr@old.test");
    const conv = randomUUID();
    await ask("Change Retry Ritu's email to rr@new.test", conv);
    const spy = vi.spyOn(Customer, "findOneAndUpdate").mockReturnValueOnce({ lean: () => Promise.reject(new mongoose.Error("simulated write failure")) } as any);
    await expect(ask("confirm customer update", conv)).rejects.toMatchObject({ code: "ACTION_FAILED", message: expect.stringContaining("NOT applied") });
    expect(await emailOf(c._id)).toBe("rr@old.test");
    spy.mockRestore();
    expect((await ask("confirm customer update", conv))?.message).toContain("Verified in the database");
    expect(await emailOf(c._id)).toBe("rr@new.test");
  });

  it("never reports success when the read-back disagrees with the write", async () => {
    const c = await seedCustomer("Phantom Pooja", "pp@old.test");
    const conv = randomUUID();
    await ask("Change Phantom Pooja's email to pp@new.test", conv);
    // The driver claims success but nothing was stored.
    vi.spyOn(Customer, "findOneAndUpdate").mockReturnValueOnce({ lean: () => Promise.resolve({ _id: c._id }) } as any);
    await expect(ask("confirm customer update", conv)).rejects.toMatchObject({ code: "ACTION_FAILED", message: expect.stringContaining("could not be verified") });
    expect(await emailOf(c._id)).toBe("pp@old.test");
    expect(await audits(c._id)).toHaveLength(0);
  });

  it("only touches the caller's tenant", async () => {
    const mine = await seedCustomer("Tenant Tara", "t@mine.test");
    const theirs = await seedCustomer("Tenant Tara", "t@theirs.test", otherTenantId);
    const conv = randomUUID();
    await ask("Change Tenant Tara's email to t@new.test", conv);
    await ask("confirm customer update", conv);
    expect(await emailOf(mine._id)).toBe("t@new.test");
    expect(await emailOf(theirs._id)).toBe("t@theirs.test");
    // A proposal can never be pointed at another tenant's customer id.
    await expect(COMMAND_ACTIONS.update_customer.buildPreview({ customerId: String(theirs._id), changes: { email: "x@y.test" } }, tenantId)).rejects.toThrow(/Customer not found/);
  });

  it("can be cancelled without changes", async () => {
    const c = await seedCustomer("Cancel Chetan", "cc@old.test");
    const conv = randomUUID();
    await ask("Change Cancel Chetan's email to cc@new.test", conv);
    expect((await ask("cancel customer update", conv))?.message).toContain("No customer details were changed");
    await expect(ask("confirm customer update", conv)).rejects.toMatchObject({ code: "MISSING_FIELD" });
    expect(await emailOf(c._id)).toBe("cc@old.test");
  });

  it("updates the named existing customer while a new-customer draft stays untouched", async () => {
    const c = await seedCustomer("Existing Esh", "ee@old.test");
    const conv = randomUUID();
    const draft = await ask("Create a customer named Kishore", conv);
    const draftId = (draft?.structured as any).proposalId;
    const before: any = await AiCommandProposal.findById(draftId).lean();
    await ask("Change Existing Esh's email to ee@new.test", conv);
    expect((await ask("confirm customer update", conv))?.message).toContain("Verified in the database");
    expect(await emailOf(c._id)).toBe("ee@new.test");
    expect(((await AiCommandProposal.findById(draftId).lean()) as any).params).toEqual(before.params);
  });
});

describe("update_customer through the Command Center routes", () => {
  it("proposes via the actions route with the target pinned, and executes once via confirm", async () => {
    const c = await seedCustomer("Command Kavya", "k@old.test");
    commandAuth.mockResolvedValue({ user: { tenantId, id: salesUserId, role: "sales" } });
    const { POST: propose } = await import("@/app/api/ai/command/actions/route");
    const res = await propose(new Request("http://test/api/ai/command/actions", { method: "POST", body: JSON.stringify({ actionType: "update_customer", params: { customerName: "Command Kavya", changes: { email: "k@new.test", tenantId: "evil" } } }) }) as any);
    expect(res.status).toBe(400); // a protected field in the request is refused outright
    expect(await emailOf(c._id)).toBe("k@old.test");

    const ok = await propose(new Request("http://test/api/ai/command/actions", { method: "POST", body: JSON.stringify({ actionType: "update_customer", params: { customerName: "Command Kavya", changes: { email: "k@new.test" } } }) }) as any);
    const body = await ok.json();
    expect(body.success).toBe(true);
    const stored: any = await AiCommandProposal.findById(body.data.proposalId).lean();
    expect(stored.params).toMatchObject({ customerId: String(c._id), expected: { email: "k@old.test" } });

    const { POST: confirm } = await import("@/app/api/ai/command/actions/[id]/confirm/route");
    const call = () => confirm(new Request("http://test", { method: "POST" }) as any, { params: Promise.resolve({ id: body.data.proposalId }) });
    const first = await call();
    expect(first.status).toBe(200);
    expect((await first.json()).redirectUrl).toBe(`/sales/customers/${c._id}`);
    expect(await emailOf(c._id)).toBe("k@new.test");
    expect((await call()).status).toBe(409); // already executed
    expect(await audits(c._id)).toHaveLength(1);

    commandAuth.mockResolvedValue({ user: { tenantId, id: financeUserId, role: "finance" } });
    const denied = await propose(new Request("http://test/api/ai/command/actions", { method: "POST", body: JSON.stringify({ actionType: "update_customer", params: { customerName: "Command Kavya", changes: { email: "k@finance.test" } } }) }) as any);
    expect(denied.status).toBe(403);
  });
});
