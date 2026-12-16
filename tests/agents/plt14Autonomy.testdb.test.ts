/**
 * PLT-14 (Cross-module 03 pp. 16-20, 34; D42): autonomy and checkpoints, tests AUT-1..7.
 * The model is a fake provider registered with the PLT-13 port (zero vendor calls); its
 * agent_runs row is the provenance the autonomous action must name.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/auth", () => ({ auth: vi.fn() }));
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import AiActionProposal from "@/models/ai/AiActionProposal";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import AiWorkflowPolicy from "@/models/ai/AiWorkflowPolicy";
import AiEvent from "@/models/ai/AiEvent";
import AgentRun from "@/models/ai/AgentRun";
import Invoice from "@/models/finance/Invoice";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import DocumentAudit from "@/models/shared/DocumentAudit";
import DocTransitionRecord from "@/models/shared/DocTransitionRecord";
import Organization from "@/models/admin/Organization";
import Workflow from "@/models/studio/Workflow";
import WorkflowRun from "@/models/studio/WorkflowRun";
import { llm, registerLlmProvider, type LlmProvider } from "@/lib/llm";
import { clearResidencyCache } from "@/lib/llm/routes";
import { applyAsAgent, undoAction, updatePolicy } from "@/lib/agents/autonomy";
import { decideProposal } from "@/lib/agents/proposals";
import { needsCheckpoint, structuralSensitive } from "@/lib/agents/checkpoint";
import { mineRules } from "@/lib/agents/ruleMiner";
import { dispatchWorkflowEvent } from "@/lib/workflows/engine";
import { PUT as putPolicy } from "@/app/api/v2/ai/policies/[id]/route";
import { GET as getCheckpoints } from "@/app/api/v2/checkpoints/route";
import { POST as applyCheckpoint } from "@/app/api/v2/checkpoints/[id]/apply/route";
import { POST as rejectCheckpoint } from "@/app/api/v2/checkpoints/[id]/reject/route";
import { POST as undoRoute } from "@/app/api/v2/actions/[auditId]/undo/route";
import { GET as activityRoute } from "@/app/api/v2/agents/[id]/activity/route";
import { POST as approveRuleRoute } from "@/app/api/v2/rules/proposed/[id]/approve/route";

const run = process.env.QA_RUN_DB_TESTS === "1";
const T = "t-plt14";
const id = () => new mongoose.Types.ObjectId().toString();
const OWNER = { kind: "user" as const, id: id(), role: "finance", name: "Owner" };
const APPROVER = { kind: "user" as const, id: id(), role: "finance", name: "Approver" };
const ADMIN = { kind: "user" as const, id: id(), role: "admin", name: "Admin" };
const AP = "ap-clerk";
const as = (u: { id: string; role: string; name: string }) => vi.mocked(auth).mockResolvedValue({ user: { id: u.id, tenantId: T, role: u.role, name: u.name } } as any);
const req = (url: string, method = "GET", body?: unknown) =>
  new NextRequest(`http://localhost${url}`, { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) });
const p = <K extends string>(o: Record<K, string>) => ({ params: Promise.resolve(o) });

const fake: LlmProvider = {
  id: "azure-openai",
  capabilities: { strictTools: true, files: true, images: true, promptCache: false, batch: false },
  async run() {
    return { output: { code: "bill" }, toolCalls: [], usage: { input: 3, cachedInput: 0, output: 2 }, provider: "azure-openai", model: "fake-reason" };
  },
  async embed() { throw new Error("not used"); },
};

/** One mocked model run of the agent; returns its agent_runs id. */
async function modelRun(): Promise<string> {
  await llm.run({ tier: "reason", tenantId: T, agentId: AP, system: "code the bill", input: [{ type: "text", text: "bill" }], maxOutputTokens: 50 });
  const row = await AgentRun.findOne({ tenantId: T, agentId: AP }).sort({ _id: -1 }).lean();
  return String(row!._id);
}

let n = 0;
async function bill(vendor: string, extra: Partial<Parameters<typeof applyAsAgent>[0]> = {}) {
  n += 1;
  return applyAsAgent({
    tenantId: T, agentId: AP, kind: "create_doc",
    params: { docType: "purchase.bill", data: { name: `BILL/${n}`, partnerId: vendor, invoiceDate: new Date("2026-06-15T10:00:00Z") } },
    subject: { type: "purchase.bill", id: "new", label: `Bill ${n}` }, summary: `Record bill ${n}`,
    amountMinor: 1_000_000, confidence: 0.95, firstTime: { counterpartyId: vendor }, undo: { action: "cancel" },
    run: { agentRunId: await modelRun(), promptVersion: "ap-v1" }, idempotencyKey: `bill-${n}`,
    ...extra,
  });
}
const approve = (proposalId: string, edits?: Record<string, unknown>) =>
  decideProposal({ tenantId: T, proposalId, decision: "approve", actor: APPROVER, edits });

describe("PLT-14 floors (pure)", () => {
  it("marks the p. 17 sensitive actions and lets ordinary ones through", () => {
    expect(structuralSensitive("finance.payment_run", "release")).toMatch(/payment run/);
    expect(structuralSensitive("hr.payroll_run", "disburse")).toBeTruthy();
    expect(structuralSensitive("tax.gst_return", "file")).toBeTruthy();
    expect(structuralSensitive("finance.posting_rule", "update")).toBeTruthy();
    expect(structuralSensitive("purchase.bill", "create")).toBeNull();
    const base = { checkpoint: "never" as const, autonomous: true, trust: {}, maxAppliedMinor: 10_000_000 };
    const prop = { kind: "create_doc", docType: "purchase.bill", action: "create", trustKeys: ["kind"], hasUndo: true, hasOwner: true };
    expect(needsCheckpoint(base, { ...prop, amountMinor: 1000 }).checkpoint).toBe(false);
    expect(needsCheckpoint(base, { ...prop, amountMinor: 50_000_001 }).reasons.join()).toMatch(/hard value cap/);
    expect(needsCheckpoint(base, { ...prop, hasUndo: false }).reasons.join()).toMatch(/no undo/);
    expect(needsCheckpoint(base, { ...prop, action: "cancel", fromState: "posted" }).reasons.join()).toMatch(/voiding/);
  });
});

describe.skipIf(!run)("PLT-14 autonomy and checkpoints (DB)", () => {
  const VENDOR_A = id();
  const VENDOR_B = id();

  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    Object.assign(process.env, { AZURE_OPENAI_CHAT_DEPLOYMENT: "gpt-in", AZURE_OPENAI_REGION: "centralindia", LLM_ENABLED_PROVIDERS: "" });
    clearResidencyCache();
    registerLlmProvider(fake);
    await Promise.all([AiActionProposal.init(), AiAttentionItem.init(), AiEvent.init(), Invoice.init(), PurchaseOrder.init(), DocumentAudit.init(), DocTransitionRecord.init(), Workflow.init(), AiWorkflowPolicy.init()]);
    await Organization.deleteMany({ subdomain: T });
    await Organization.create({ name: T, subdomain: T, ownerUserId: new mongoose.Types.ObjectId(OWNER.id) });
  });

  afterAll(async () => {
    await Organization.deleteMany({ subdomain: T });
  });

  beforeEach(async () => {
    n = 0;
    await Promise.all([
      AiActionProposal.deleteMany({ tenantId: T }), AiAttentionItem.deleteMany({ tenantId: T }), AiWorkflowPolicy.deleteMany({ tenantId: T }),
      AiEvent.deleteMany({ tenantId: T }), AgentRun.collection.deleteMany({ tenantId: T }), Invoice.deleteMany({ tenantId: T }), PurchaseOrder.deleteMany({ tenantId: T }),
      mongoose.connection.collection("doc_audits").deleteMany({ tenantId: T }), DocTransitionRecord.deleteMany({ tenantId: T }),
      Workflow.deleteMany({ tenantId: T }), WorkflowRun.deleteMany({ tenantId: T }), mongoose.connection.collection("users").deleteMany({ tenantId: T }),
    ]);
    await mongoose.connection.collection("users").insertMany([
      { _id: new mongoose.Types.ObjectId(OWNER.id), tenantId: T, role: "finance", name: "Owner", email: "owner@plt14.test" },
      { _id: new mongoose.Types.ObjectId(APPROVER.id), tenantId: T, role: "finance", name: "Approver", email: "approver@plt14.test" },
    ]);
    // The tenant validated ap-clerk for autonomy (D39 kill-switch default stays off elsewhere).
    await AiWorkflowPolicy.create({ tenantId: T, workflowId: AP, maxAutonomyLevel: "execute", killSwitchEnabled: true });
    await updatePolicy(T, `${AP}:purchase.bill:create`, { accountableOwnerId: OWNER.id }, ADMIN);
  });

  it("AUT-1: a payment run cannot be set to checkpoint never through the API, even by an admin; non-admins cannot change policies", async () => {
    as(ADMIN);
    const res = await putPolicy(req(`/api/v2/ai/policies/${AP}:finance.payment_run:release`, "PUT", { checkpoint: "never" }), p({ id: `${AP}:finance.payment_run:release` }));
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("SENSITIVE_FLOOR");
    // Saving other fields still stores checkpoint "always".
    const ok = await putPolicy(req("/x", "PUT", { firstTimeApprovals: 1 }), p({ id: `${AP}:finance.payment_run:release` }));
    expect(ok.status).toBe(200);
    expect((await ok.json()).policy.checkpoint).toBe("always");
    as(OWNER);
    expect((await putPolicy(req("/x", "PUT", { checkpoint: "never" }), p({ id: `${AP}:purchase.bill:create` }))).status).toBe(403);
    // Policy changes are audited.
    expect(await DocumentAudit.countDocuments({ tenantId: T, docType: "ai.policy" })).toBeGreaterThanOrEqual(2);
  });

  it("AUT-2: the first three bills from a new vendor stop at a checkpoint; the fourth posts on its own; a new vendor asks again", async () => {
    for (let i = 0; i < 3; i++) {
      const r = await bill(VENDOR_A);
      expect(r.mode).toBe("checkpoint");
      expect((r as any).reasons.join()).toMatch(/first-time/);
      await approve((r as any).proposalId);
    }
    expect(await Invoice.countDocuments({ tenantId: T })).toBe(3);
    const fourth = await bill(VENDOR_A);
    expect(fourth.mode).toBe("autonomous");
    expect(await Invoice.countDocuments({ tenantId: T, name: "BILL/4", state: "draft" })).toBe(1);
    const newVendor = await bill(VENDOR_B);
    expect(newVendor.mode).toBe("checkpoint");
    expect((newVendor as any).reasons).toEqual([`first-time: party:${VENDOR_B}`]);
  });

  it("AUT-3: an edit on a first-time approval resets the count (also a rejection)", async () => {
    await approve(((await bill(VENDOR_A)) as any).proposalId);
    await approve(((await bill(VENDOR_A)) as any).proposalId);
    const third = (await bill(VENDOR_A)) as any;
    await approve(third.proposalId, { data: { name: "BILL/3-EDITED", partnerId: VENDOR_A, invoiceDate: new Date("2026-06-15T10:00:00Z") } });
    const row = await AiWorkflowPolicy.findOne({ tenantId: T, workflowId: `${AP}:purchase.bill:create` }).lean();
    expect(row!.trust).toMatchObject({ kind: 0, [`party:${VENDOR_A}`]: 0 });
    expect((await bill(VENDOR_A)).mode).toBe("checkpoint");

    // Through the routes: apply is idempotent by key, reject resets.
    const r = (await bill(VENDOR_A)) as any;
    as(APPROVER);
    const a1 = await applyCheckpoint(req("/x", "POST", { idempotencyKey: "k1" }), p({ id: r.proposalId }));
    expect(a1.status).toBe(200);
    const a2 = await applyCheckpoint(req("/x", "POST", { idempotencyKey: "k1" }), p({ id: r.proposalId }));
    expect((await a2.json()).replayed).toBe(true);
    expect((await applyCheckpoint(req("/x", "POST", {}), p({ id: r.proposalId }))).status).toBe(400);
    const r2 = (await bill(VENDOR_A)) as any;
    expect((await rejectCheckpoint(req("/x", "POST"), p({ id: r2.proposalId }))).status).toBe(200);
    const after = await AiWorkflowPolicy.findOne({ tenantId: T, workflowId: `${AP}:purchase.bill:create` }).lean();
    expect(after!.trust!.kind).toBe(0);

    const queue = await (await getCheckpoints(req("/api/v2/checkpoints?status=pending"))).json();
    expect(queue.checkpoints.every((c: any) => c.kind === "proposal")).toBe(true);
  });

  it("AUT-4: an autonomous action whose real effects differ from its preview aborts with no write", async () => {
    await AiWorkflowPolicy.updateOne({ tenantId: T, workflowId: `${AP}:purchase.bill:create` }, { $set: { checkpoint: "never" } });
    const before = { bills: await Invoice.countDocuments({ tenantId: T }), audits: await DocumentAudit.countDocuments({ tenantId: T }), events: await AiEvent.countDocuments({ tenantId: T }) };
    const wrong = { docType: "purchase.bill", action: "create", fromState: null, toState: "posted", changedFields: ["name"] };
    await expect(bill(VENDOR_A, { preview: wrong })).rejects.toMatchObject({ code: "PREVIEW_MISMATCH", status: 409 });
    expect(await Invoice.countDocuments({ tenantId: T })).toBe(before.bills);
    expect(await DocumentAudit.countDocuments({ tenantId: T })).toBe(before.audits);
    expect(await AiEvent.countDocuments({ tenantId: T })).toBe(before.events);
    // Without a tampered preview the same action runs.
    expect((await bill(VENDOR_A)).mode).toBe("autonomous");
  });

  it("AUT-5: a 3% undo rate in one day pauses the agent and returns it to checkpoint mode", async () => {
    await AiWorkflowPolicy.updateOne({ tenantId: T, workflowId: `${AP}:purchase.bill:create` }, { $set: { checkpoint: "never" } });
    const day = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    await AiWorkflowPolicy.updateOne({ tenantId: T, workflowId: AP }, { $set: { stats: { day, actions: 99, undos: 2, errors: 0 } } });
    const done = (await bill(VENDOR_A)) as any; // 100 actions today
    expect(done.mode).toBe("autonomous");
    expect((await AiWorkflowPolicy.findOne({ tenantId: T, workflowId: AP }).lean())!.paused).toBeFalsy(); // 2% is not over the limit

    as(APPROVER);
    const res = await undoRoute(req("/x", "POST", { reasonCode: "wrong_vendor" }), p({ auditId: done.auditId }));
    expect(res.status).toBe(200);
    expect((await Invoice.findById(done.doc._id).lean())!.state).toBe("cancelled");
    expect((await undoRoute(req("/x", "POST", { reasonCode: "again" }), p({ auditId: done.auditId }))).status).toBe(409);

    const agentRow = await AiWorkflowPolicy.findOne({ tenantId: T, workflowId: AP }).lean();
    expect(agentRow).toMatchObject({ paused: true, stats: { actions: 100, undos: 3 } });
    expect(agentRow!.pausedReason).toMatch(/undo rate 3\.0%/);
    expect(await AiAttentionItem.countDocuments({ tenantId: T, kind: "exception", severity: "critical" })).toBe(1);
    const next = await bill(VENDOR_A);
    expect(next.mode).toBe("checkpoint");
    expect((next as any).reasons).toContain("agent paused by circuit breaker");

    // An admin resumes it.
    await updatePolicy(T, AP, { paused: false }, ADMIN);
    expect((await bill(VENDOR_A)).mode).toBe("autonomous");

    // Kill switch: module off stops new runs within one request.
    await updatePolicy(T, "module:procurement", { enabled: false }, ADMIN);
    await expect(bill(VENDOR_A)).rejects.toMatchObject({ code: "AGENT_DISABLED", status: 423 });
  });

  it("AUT-6: a mined rule, once approved, handles its case with no agent_runs row", async () => {
    // 20 identical, never-reversed decisions: submit a draft PO when the PO is raised from a requisition.
    await updatePolicy(T, `${AP}:purchase.order:submit`, { accountableOwnerId: OWNER.id, checkpoint: "never" }, ADMIN);
    const po = (name: string) => PurchaseOrder.create({ tenantId: T, name, partnerId: new mongoose.Types.ObjectId(), dateOrder: new Date("2026-06-15T10:00:00Z"), status: "draft", orderLines: [], createdBy: new mongoose.Types.ObjectId(OWNER.id) });
    const decision = { key: "po.from_requisition=>submit", trigger: "purchase.order.raised", when: { "==": [{ var: "source" }, "requisition"] } };
    for (let i = 0; i < 20; i++) {
      const doc = await po(`PO/M/${i}`);
      const r = await applyAsAgent({
        tenantId: T, agentId: AP, kind: "transition", params: { docType: "purchase.order", docId: String(doc._id), action: "submit" },
        subject: { type: "purchase.order", id: String(doc._id), label: doc.name }, summary: "Submit PO", undo: { action: "cancel" },
        run: { agentRunId: await modelRun(), promptVersion: "ap-v1" }, decision, idempotencyKey: `submit-${i}`,
      });
      expect(r.mode).toBe("autonomous");
    }
    const mined = await mineRules(T);
    expect(mined.proposed).toHaveLength(1);
    const wf = await Workflow.findOne({ tenantId: T, key: mined.proposed[0] }).lean<Record<string, any>>();
    expect(wf).toMatchObject({ status: "draft", source: "agent_suggested", trigger: { event: "purchase.order.raised" } });
    expect((await mineRules(T)).proposed).toHaveLength(0); // proposed once

    as(OWNER);
    expect((await approveRuleRoute(req("/x", "POST"), p({ id: String(wf!._id) }))).status).toBe(403);
    as(ADMIN);
    expect((await approveRuleRoute(req("/x", "POST"), p({ id: String(wf!._id) }))).status).toBe(200);

    const runsBefore = await AgentRun.countDocuments({ tenantId: T });
    const target = await po("PO/RULE/1");
    const out = await dispatchWorkflowEvent(T, "purchase.order.raised", { documentId: String(target._id), source: "requisition" });
    expect(out.ran).toBe(1);
    expect((await PurchaseOrder.findById(target._id).lean<Record<string, any>>())!.status).not.toBe("draft");
    expect(await AgentRun.countDocuments({ tenantId: T })).toBe(runsBefore);
    // The condition holds: another source is left alone.
    const other = await po("PO/RULE/2");
    await dispatchWorkflowEvent(T, "purchase.order.raised", { documentId: String(other._id), source: "manual" });
    expect((await PurchaseOrder.findById(other._id).lean<Record<string, any>>())!.status).toBe("draft");
  });

  it("AUT-7: every autonomous action has an audit row with the accountable owner, provider, model and prompt version", async () => {
    await AiWorkflowPolicy.updateOne({ tenantId: T, workflowId: `${AP}:purchase.bill:create` }, { $set: { checkpoint: "never" } });
    const a = (await bill(VENDOR_A)) as any;
    const b = (await bill(VENDOR_B)) as any;
    expect([a.mode, b.mode]).toEqual(["autonomous", "autonomous"]);
    const rows = await DocumentAudit.find({ tenantId: T, "agent.autonomous": true }).lean<Array<Record<string, any>>>();
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.agent).toMatchObject({ agentId: AP, accountableOwnerId: OWNER.id, provider: "azure-openai", model: "fake-reason", promptVersion: "ap-v1" });
      expect(r.actor).toMatchObject({ kind: "agent", id: OWNER.id });
      expect(await AgentRun.exists({ _id: r.agent.agentRunId, tenantId: T })).toBeTruthy();
    }
    // Approved checkpoints name the approver too.
    await AiWorkflowPolicy.updateOne({ tenantId: T, workflowId: `${AP}:purchase.bill:create` }, { $set: { checkpoint: "first_time", trust: {} } });
    await approve(((await bill(VENDOR_A)) as any).proposalId);
    const approved = await DocumentAudit.findOne({ tenantId: T, "agent.autonomous": false }).lean<Record<string, any>>();
    expect(approved).toMatchObject({ actor: { id: APPROVER.id }, agent: { accountableOwnerId: OWNER.id, model: "fake-reason" } });

    // Digest / timeline.
    as(APPROVER);
    const from = new Date(Date.now() - 3600_000).toISOString();
    const act = await (await activityRoute(req(`/api/v2/agents/${AP}/activity?from=${from}`), p({ id: AP }))).json();
    expect(act.actions).toHaveLength(3);
    expect(act.summary.byDocType["purchase.bill"]).toMatchObject({ count: 3, autonomous: 2 });
    expect(act.actions.filter((x: any) => x.canUndo)).toHaveLength(2);
  });

  it("undo refuses outside the window and actions without undo stop at a checkpoint", async () => {
    await AiWorkflowPolicy.updateOne({ tenantId: T, workflowId: `${AP}:purchase.bill:create` }, { $set: { checkpoint: "never" } });
    const noUndo = await bill(VENDOR_A, { undo: undefined });
    expect((noUndo as any).reasons).toContain("sensitive: no undo");
    const done = (await bill(VENDOR_A)) as any;
    await mongoose.connection.collection("doc_audits").updateOne({ _id: new mongoose.Types.ObjectId(done.auditId) }, { $set: { createdAt: new Date(Date.now() - 8 * 86_400_000) } });
    await expect(undoAction({ tenantId: T, auditId: done.auditId, actor: APPROVER, reasonCode: "late" })).rejects.toMatchObject({ code: "UNDO_WINDOW_CLOSED" });
  });
});
