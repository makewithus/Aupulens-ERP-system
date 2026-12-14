/**
 * PLT-10 (Cross-module 03 pp. 12-15, 34; D39): agent registry, proposals with the five handlers,
 * attention items in the cross-module Inbox, and per-agent autonomy from ai_policies.
 * No model call: proposals are raised directly, as an agent's code would.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import AiActionProposal from "@/models/ai/AiActionProposal";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import AiWorkflowPolicy from "@/models/ai/AiWorkflowPolicy";
import AiEvent from "@/models/ai/AiEvent";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import DocumentAudit from "@/models/shared/DocumentAudit";
import DocTransitionRecord from "@/models/shared/DocTransitionRecord";
import { AGENTS, PROPOSAL_KINDS, getAgent } from "@/lib/agents/registry";
import { agentAutonomy, decideProposal, listInbox, propose, raiseAttention, updateInboxItem } from "@/lib/agents/proposals";
import { requiredEvalSuites } from "@/lib/llm/routes";
import { upsertPartyWithRole } from "@/lib/masters/partyService";

const runDb = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-plt10";
const user = (role: string) => ({ kind: "user" as const, id: new mongoose.Types.ObjectId().toString(), role, name: role });
const FIN = user("finance");
const HR = user("hr");
const SALES = user("sales");
const ADMIN = user("admin");
const subject = { type: "purchase.order", id: "new", label: "Draft PO" };

describe("PLT-10 agent registry (pure)", () => {
  it("registers the 18 Cross-Module agents + Stage 6 Finance agents with valid kinds, aliases, and eval sets", () => {
    expect(AGENTS.length).toBeGreaterThanOrEqual(29);
    expect(new Set(AGENTS.map((a) => a.id)).size).toBe(AGENTS.length);
    for (const a of AGENTS) for (const k of a.kinds) expect(PROPOSAL_KINDS).toContain(k);
    expect(getAgent("aupulens")!.kinds).toEqual([...PROPOSAL_KINDS]);
    expect(getAgent("payroll-checker")!.kinds).toEqual([]);
    expect(getAgent("payables")?.id).toBe("ap-clerk");
    expect(getAgent("reconcile")?.id).toBe("bank-matcher");
    expect(getAgent("tax-agent")?.defaultAutonomy).toBe("never_autonomous");
    expect(requiredEvalSuites("reason")).toContain("EVAL-ap-clerk");
    expect(requiredEvalSuites("fast")).toContain("EVAL-sales-desk");
    expect(requiredEvalSuites("fast")).toContain("EVAL-bank-matcher");
  });
});

describe.skipIf(!runDb)("PLT-10 proposals and Inbox (DB)", () => {
  const vendorId = new mongoose.Types.ObjectId();
  const productId = new mongoose.Types.ObjectId();
  const poData = (name: string) => ({
    name,
    partnerId: vendorId,
    dateOrder: new Date("2026-06-15T10:00:00Z"),
    orderLines: [{ productId, name: "Lens", productQty: 2, priceUnit: 500, priceSubtotal: 1000 }],
  });
  const poProposal = (name = "PO/AG/001") =>
    propose({ tenantId: T, agentId: "ap-clerk", kind: "create_doc", params: { docType: "purchase.order", data: poData(name) }, subject, preview: { summary: "Draft a PO for lenses", reason: "Reorder point reached", evidence: [{ label: "Stock below min" }] }, severity: "warn", amountMinor: 100000 });

  beforeAll(async () => {
    await connectDB();
    await Promise.all([AiActionProposal.init(), AiAttentionItem.init(), AiEvent.init(), PurchaseOrder.init(), Party.init(), PartyRole.init(), DocumentAudit.init(), DocTransitionRecord.init()]);
  });

  beforeEach(async () => {
    await Promise.all([
      AiActionProposal.deleteMany({ tenantId: T }),
      AiAttentionItem.deleteMany({ tenantId: T }),
      AiWorkflowPolicy.deleteMany({ tenantId: T }),
      AiEvent.deleteMany({ tenantId: T }),
      PurchaseOrder.deleteMany({ tenantId: T }),
      Party.deleteMany({ tenantId: T }),
      PartyRole.deleteMany({ tenantId: T }),
      mongoose.connection.collection("doc_audits").deleteMany({ tenantId: T }),
      DocTransitionRecord.deleteMany({ tenantId: T }),
    ]);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
  });

  it("refuses unknown agents, kinds outside the agent's list and malformed params", async () => {
    await expect(propose({ tenantId: T, agentId: "ghost", kind: "create_doc", params: {}, subject, preview: { summary: "x" } })).rejects.toMatchObject({ code: "AGENT_UNKNOWN" });
    await expect(propose({ tenantId: T, agentId: "payroll-checker", kind: "transition", params: {}, subject, preview: { summary: "x" } })).rejects.toMatchObject({ code: "KIND_NOT_ALLOWED" });
    await expect(
      propose({ tenantId: T, agentId: "production-planner", kind: "schedule", params: { docType: "purchase.order", docId: "1", fields: { status: "done" } }, subject, preview: { summary: "x" } }),
    ).rejects.toMatchObject({ code: "BAD_PARAMS" });
    expect(await AiActionProposal.countDocuments({ tenantId: T })).toBe(0);
  });

  it("puts a proposal in the right inboxes and runs create_doc through the kernel on approval (with edits, once)", async () => {
    const { proposal, attentionItem } = await poProposal();
    expect(attentionItem).toMatchObject({ kind: "proposal", module: "procurement", state: "open", severity: "warn", workflowId: "ap-clerk" });
    expect(attentionItem.runId).toBeUndefined();

    expect((await listInbox(T, FIN)).map((i) => String(i.proposalId))).toEqual([String(proposal._id)]);
    expect(await listInbox(T, HR)).toHaveLength(0);
    expect(await listInbox(T, ADMIN)).toHaveLength(1);
    await expect(decideProposal({ tenantId: T, proposalId: String(proposal._id), decision: "approve", actor: HR })).rejects.toMatchObject({ status: 403 });

    const { proposal: done } = await decideProposal({
      tenantId: T, proposalId: String(proposal._id), decision: "approve", actor: FIN, edits: { data: poData("PO/AG/001-EDITED") },
    });
    expect(done).toMatchObject({ status: "executed", decidedBy: { id: FIN.id } });
    const po = await PurchaseOrder.findOne({ tenantId: T }).lean<Record<string, any>>();
    expect(po).toMatchObject({ name: "PO/AG/001-EDITED", status: "draft" });
    expect((done as any).resultRef).toBe(`purchase.order:${po!._id}`);
    expect(await listInbox(T, FIN)).toHaveLength(0);
    expect((await listInbox(T, FIN, { state: "done" }))[0].state).toBe("done");
    await expect(decideProposal({ tenantId: T, proposalId: String(proposal._id), decision: "approve", actor: FIN })).rejects.toMatchObject({ status: 409 });
  });

  it("runs a transition under the approver's authority and releases the claim when execution fails", async () => {
    const { proposal } = await poProposal();
    await decideProposal({ tenantId: T, proposalId: String(proposal._id), decision: "approve", actor: FIN });
    const po = await PurchaseOrder.findOne({ tenantId: T }).lean<Record<string, any>>();

    const bad = await propose({ tenantId: T, agentId: "ap-clerk", kind: "transition", params: { docType: "purchase.order", docId: String(po!._id), action: "approve" }, subject, preview: { summary: "Approve PO" } });
    await expect(decideProposal({ tenantId: T, proposalId: String(bad.proposal._id), decision: "approve", actor: FIN })).rejects.toMatchObject({ status: 409 });
    const released = await AiActionProposal.findById(bad.proposal._id).lean<Record<string, any>>();
    expect(released).toMatchObject({ status: "proposed" });
    expect(released!.lastError).toMatch(/transition|not allowed|invalid/i);

    const ok = await propose({ tenantId: T, agentId: "ap-clerk", kind: "transition", params: { docType: "purchase.order", docId: String(po!._id), action: "submit" }, subject, preview: { summary: "Submit PO" } });
    await decideProposal({ tenantId: T, proposalId: String(ok.proposal._id), decision: "approve", actor: FIN });
    expect((await PurchaseOrder.findById(po!._id).lean<Record<string, any>>())!.status).not.toBe("draft");
    const audit = await mongoose.connection.collection("doc_audits").findOne({ tenantId: T, action: "submit" });
    expect(audit?.actor?.id).toBe(FIN.id);
  });

  it("sends a message draft only on approval, via the outbox", async () => {
    const draft = (to: string) =>
      propose({ tenantId: T, agentId: "deal-coach", kind: "message_draft", params: { channel: "email", to, subject: "Follow-up", body: "Hello" }, subject: { type: "crm.opportunity", id: "o1", label: "Deal" }, preview: { summary: "Follow-up email" } });
    const rejected = await draft("a@example.com");
    await decideProposal({ tenantId: T, proposalId: String(rejected.proposal._id), decision: "reject", actor: SALES });
    expect(await AiEvent.countDocuments({ tenantId: T, eventKey: "agent.message.approved" })).toBe(0);

    const approved = await draft("b@example.com");
    await expect(decideProposal({ tenantId: T, proposalId: String(approved.proposal._id), decision: "approve", actor: FIN })).rejects.toMatchObject({ status: 403 });
    await decideProposal({ tenantId: T, proposalId: String(approved.proposal._id), decision: "approve", actor: SALES });
    const evt = await AiEvent.findOne({ tenantId: T, eventKey: "agent.message.approved" }).lean<Record<string, any>>();
    expect(evt).toMatchObject({ stream: "business", dedupeKey: `proposal:${approved.proposal._id}` });
    expect(evt!.payload).toMatchObject({ to: "b@example.com", approvedBy: SALES.id, agentId: "deal-coach" });
  });

  it("updates master data through the party service (merge stays admin/finance only)", async () => {
    const a = await upsertPartyWithRole({ tenantId: T, legalName: "Deccan Steel Supplies", role: "vendor" });
    const b = await upsertPartyWithRole({ tenantId: T, legalName: "Kaveri Optics", role: "vendor" });
    const upd = await propose({ tenantId: T, agentId: "party-steward", kind: "update_master", params: { master: "party", op: "update", partyId: String(a.party._id), fields: { displayName: "Deccan Steel" } }, subject: { type: "party", id: String(a.party._id), label: "Deccan" }, preview: { summary: "Fix display name" } });
    await decideProposal({ tenantId: T, proposalId: String(upd.proposal._id), decision: "approve", actor: ADMIN });
    expect((await Party.findById(a.party._id).lean<Record<string, any>>())!.displayName).toBe("Deccan Steel");

    const merge = await propose({ tenantId: T, agentId: "trade-compliance", kind: "update_master", params: { master: "party", op: "merge", survivorId: String(a.party._id), duplicateId: String(b.party._id) }, subject: { type: "party", id: String(b.party._id), label: "Kaveri" }, preview: { summary: "Merge" } });
    const INV = user("inventory");
    await expect(decideProposal({ tenantId: T, proposalId: String(merge.proposal._id), decision: "approve", actor: INV })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await AiActionProposal.countDocuments({ _id: merge.proposal._id, status: "proposed" })).toBe(1);
  });

  it("raises deduped attention items, snoozes and closes them, and shows legacy finance items", async () => {
    const raise = () => raiseAttention({ tenantId: T, agentId: "payroll-checker", kind: "anomaly", dedupeKey: "run-1", title: "Payroll up 40 percent vs last month", why: "Variance check", subject: { type: "hr.payroll_run", id: "r1", label: "Dec run" }, severity: "critical" });
    const first = await raise();
    await raise();
    expect(await AiAttentionItem.countDocuments({ tenantId: T, kind: "anomaly" })).toBe(1);
    expect((await listInbox(T, HR)).map((i) => String(i._id))).toEqual([String(first!._id)]);

    await updateInboxItem(T, HR, String(first!._id), { op: "snooze", until: new Date(Date.now() + 3600_000) });
    expect(await listInbox(T, HR)).toHaveLength(0);
    expect(await listInbox(T, HR, { state: "snoozed" })).toHaveLength(1);
    await updateInboxItem(T, HR, String(first!._id), { op: "done" });
    expect(await listInbox(T, HR, { state: "done" })).toHaveLength(1);
    await expect(updateInboxItem(T, FIN, String(first!._id), { op: "reopen" })).rejects.toMatchObject({ status: 404 });

    // A pre-PLT-10 finance escalation (no kind/module/state) still shows, as a finance exception.
    await AiAttentionItem.collection.insertOne({ tenantId: T, workflowId: "close_readiness", runId: new mongoose.Types.ObjectId(), priority: "high", what: "Bank not reconciled", why: "x", evidence: [], oneClickActions: [], status: "open", dedupeKey: "legacy-1", createdAt: new Date() });
    const fin = await listInbox(T, FIN, { module: "finance", kind: "exception" });
    expect(fin).toHaveLength(1);
    expect(fin[0]).toMatchObject({ module: "finance", kind: "exception", severity: "critical" });
    expect(await listInbox(T, HR, { module: "finance" })).toHaveLength(0);
  });

  it("caps autonomy at the registry ceiling and the tenant's ai_policies row", async () => {
    expect(await agentAutonomy(T, "credit-controller")).toBe("recommend"); // kill switch off by default
    await AiWorkflowPolicy.create({ tenantId: T, workflowId: "credit-controller", maxAutonomyLevel: "controlled_autonomous", killSwitchEnabled: true, confidenceThreshold: 0.9, historicalStabilityThreshold: 0.9 });
    expect(await agentAutonomy(T, "credit-controller")).toBe("execute");
    await AiWorkflowPolicy.create({ tenantId: T, workflowId: "deal-coach", maxAutonomyLevel: "execute", killSwitchEnabled: true, confidenceThreshold: 0.9, historicalStabilityThreshold: 0.9 });
    expect(await agentAutonomy(T, "deal-coach")).toBe("recommend");
  });
});
