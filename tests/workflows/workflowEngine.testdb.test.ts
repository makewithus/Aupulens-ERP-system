/**
 * PLT-08 (CM03 pp. 9-10, 34): Unified workflow engine on the outbox relay worker,
 * multi-level ApprovalPolicies (quorum, conditional tiers, SLA escalation),
 * durable wait/approval pauses & resumption, kernel.transition() bridge, and dry-run replay.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { NextRequest } from "next/server";
import connectDB from "@/lib/db";
import "@/lib/dbModels";
import User from "@/models/auth/User";
import Project from "@/models/shared/Project";
import DocumentAudit from "@/models/shared/DocumentAudit";
import DocTransitionRecord from "@/models/shared/DocTransitionRecord";
import AiEvent from "@/models/ai/AiEvent";
import AiActionProposal from "@/models/ai/AiActionProposal";
import CrmNotification from "@/models/crm/Notification";
import Workflow, { WORKFLOW_SOURCE, WORKFLOW_STATUS } from "@/models/studio/Workflow";
import WorkflowRun, { WORKFLOW_RUN_STATUS } from "@/models/studio/WorkflowRun";
import PlatformApprovalPolicy, { PlatformApprovalRequest } from "@/models/platform/ApprovalPolicy";
import { createDocument } from "@/lib/kernel";
import { enqueueBusinessEvent } from "@/lib/events/outbox";
import { runEventsRelay } from "@/lib/events/relay";
import { matchApplicablePolicyLevels, sweepOverdueApprovals } from "@/lib/workflows/approvals";
import {
  decideAndResumeApproval,
  dryRunReplayWorkflow,
  executeUnifiedWorkflow,
} from "@/lib/workflows/engine";
import { workflowRelayHandler } from "@/lib/workflows/relayHandler";
import { evaluateJsonLogic, evaluateUnifiedConditions, normalizeWorkflowStep, parseDurationMs } from "@/lib/workflows/types";
import { GET as listWorkflowsRoute, POST as createWorkflowRoute } from "@/app/api/v2/workflows/route";
import { POST as dryRunRoute } from "@/app/api/v2/workflows/[id]/dry-run/route";
import { POST as createPolicyRoute } from "@/app/api/v2/workflows/approval-policies/route";
import { POST as decideApprovalRoute } from "@/app/api/v2/workflows/approvals/[id]/decide/route";

const TENANT_A = "t-plt08-a";
const TENANT_B = "t-plt08-b";

const ADMIN_ID = new mongoose.Types.ObjectId();
const FINANCE_ID = new mongoose.Types.ObjectId();
const OPS_ID = new mongoose.Types.ObjectId();
const OTHER_USER_ID = new mongoose.Types.ObjectId();

let activeUser: { id: string; tenantId: string; role: string; name: string } = {
  id: String(ADMIN_ID),
  tenantId: TENANT_A,
  role: "admin",
  name: "Admin A",
};

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => ({ user: activeUser })),
}));

const runDb = process.env.QA_RUN_DB_TESTS === "1";

function req(url: string, opts?: { method?: string; body?: unknown }) {
  return new NextRequest(url, {
    method: opts?.method ?? "GET",
    headers: opts?.body !== undefined ? { "content-type": "application/json" } : {},
    ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
}

describe("PLT-08 pure workflow logic & JSONLogic evaluator", () => {
  it("evaluates sandboxed JSONLogic expressions and blocks prototype keys", () => {
    const vars = {
      payload: { amountMinor: 600_000, status: "draft", doc: { nested: "ok" } },
      doc: { amountMinor: 600_000 },
    };
    expect(evaluateJsonLogic({ ">=": [{ var: "payload.amountMinor" }, 500_000] }, vars)).toBe(true);
    expect(evaluateJsonLogic({ "<": [{ var: "payload.amountMinor" }, 500_000] }, vars)).toBe(false);
    expect(
      evaluateJsonLogic(
        {
          and: [
            { "==": [{ var: "payload.status" }, "draft"] },
            { in: [{ var: "payload.doc.nested" }, ["ok", "done"]] },
          ],
        },
        vars,
      ),
    ).toBe(true);
    expect(evaluateJsonLogic({ "==": [{ var: "__proto__.polluted" }, undefined] }, vars)).toBe(true);
    expect(evaluateJsonLogic({ "==": [{ var: "constructor.name" }, "Object"] }, vars)).toBe(false);
  });

  it("evaluates legacy conditions alongside JSONLogic and normalizes steps", () => {
    const vars = { payload: { tier: "enterprise", score: 85 } };
    expect(
      evaluateUnifiedConditions(
        [{ field: "tier", operator: "equals", value: "enterprise" }],
        { ">": [{ var: "score" }, 80] },
        vars,
      ),
    ).toBe(true);

    expect(normalizeWorkflowStep({ kind: "approval", policyKey: "po.approve" })).toMatchObject({
      kind: "approval",
      policyKey: "po.approve",
    });
    expect(normalizeWorkflowStep({ type: "send_whatsapp", params: { message: "hi" } })).toMatchObject({
      kind: "action",
      action: "send_message",
    });
    expect(parseDurationMs("2h")).toBe(7_200_000);
  });

  it("filters approval policy levels cleanly by condition and level order", () => {
    const levels = [
      { level: 2, when: { ">=": [{ var: "amountMinor" }, 500_000] }, approvers: { role: "admin" }, quorum: "all" as const },
      { level: 1, approvers: { role: "finance" }, quorum: 1 as const },
    ];
    const low = matchApplicablePolicyLevels(levels, { amountMinor: 100_000 });
    expect(low.map((l) => l.level)).toEqual([1]);

    const high = matchApplicablePolicyLevels(levels, { amountMinor: 600_000 });
    expect(high.map((l) => l.level)).toEqual([1, 2]);
  });
});

describe.skipIf(!runDb)("PLT-08 Workflow Engine, Approvals & Dry-Run Replay (DB)", () => {
  beforeAll(async () => {
    await connectDB();
    await Promise.all([
      User.init(),
      Project.init(),
      DocumentAudit.init(),
      DocTransitionRecord.init(),
      AiEvent.init(),
      AiActionProposal.init(),
      CrmNotification.init(),
      Workflow.init(),
      WorkflowRun.init(),
      PlatformApprovalPolicy.init(),
      PlatformApprovalRequest.init(),
    ]);
  });

  beforeEach(async () => {
    activeUser = { id: String(ADMIN_ID), tenantId: TENANT_A, role: "admin", name: "Admin A" };
    await Promise.all([
      User.deleteMany({ tenantId: { $in: [TENANT_A, TENANT_B] } }),
      Project.deleteMany({ tenantId: { $in: [TENANT_A, TENANT_B] } }),
      DocumentAudit.collection.deleteMany({ tenantId: { $in: [TENANT_A, TENANT_B] } }),
      DocTransitionRecord.deleteMany({ tenantId: { $in: [TENANT_A, TENANT_B] } }),
      AiEvent.deleteMany({ tenantId: { $in: [TENANT_A, TENANT_B] } }),
      AiActionProposal.deleteMany({ tenantId: { $in: [TENANT_A, TENANT_B] } }),
      CrmNotification.deleteMany({ tenantId: { $in: [TENANT_A, TENANT_B] } }),
      Workflow.deleteMany({ tenantId: { $in: [TENANT_A, TENANT_B] } }),
      WorkflowRun.deleteMany({ tenantId: { $in: [TENANT_A, TENANT_B] } }),
      PlatformApprovalPolicy.deleteMany({ tenantId: { $in: [TENANT_A, TENANT_B] } }),
      PlatformApprovalRequest.deleteMany({ tenantId: { $in: [TENANT_A, TENANT_B] } }),
    ]);

    await User.create([
      { _id: ADMIN_ID, tenantId: TENANT_A, name: "Admin A", email: "admin-a@plt08.test", phone: "+919900000001", password: "secret123", role: "admin", status: "active" },
      { _id: FINANCE_ID, tenantId: TENANT_A, name: "Finance A", email: "fin-a@plt08.test", phone: "+919900000002", password: "secret123", role: "finance", status: "active" },
      { _id: OPS_ID, tenantId: TENANT_A, name: "Ops A", email: "ops-a@plt08.test", phone: "+919900000003", password: "secret123", role: "project", status: "active" },
      { _id: OTHER_USER_ID, tenantId: TENANT_B, name: "User B", email: "user-b@plt08.test", phone: "+919900000004", password: "secret123", role: "admin", status: "active" },
    ]);
  });

  afterAll(async () => {
    await mongoose.disconnect().catch(() => {});
  });

  it("executes kernel.transition() as system actor from events-relay when doc.created fires", async () => {
    const createWfRes = await createWorkflowRoute(
      req("http://localhost/api/v2/workflows", {
        method: "POST",
        body: {
          name: "Auto-activate high-priority project",
          key: "auto-activate-project",
          source: WORKFLOW_SOURCE.STUDIO,
          status: WORKFLOW_STATUS.LIVE,
          trigger: { event: "doc.created" },
          conditionsJsonLogic: { "==": [{ var: "payload.docType" }, "projects.project"] },
          steps: [
            { kind: "action", action: "log", args: { message: "Activating {{payload.documentNumber}}" } },
            { kind: "action", action: "transition", args: { action: "activate" } },
          ],
        },
      }),
    );
    expect(createWfRes.status).toBe(201);

    const created = await createDocument({
      tenantId: TENANT_A,
      docType: "projects.project",
      data: { name: "Solar Grid Rollout" },
      actor: { kind: "user", id: String(ADMIN_ID), role: "admin", name: "Admin A" },
    });
    expect(created.doc.status).toBe("planning");

    const summary = await runEventsRelay({ handlers: [workflowRelayHandler] });
    expect(summary.delivered).toBeGreaterThanOrEqual(1);

    const refreshed = await Project.findOne({ _id: created.doc._id, tenantId: TENANT_A }).lean();
    expect(refreshed?.status).toBe("active");

    const sysAudit = await DocumentAudit.findOne({
      tenantId: TENANT_A,
      docId: created.doc._id,
      action: "activate",
    }).lean();
    expect(sysAudit?.actor).toMatchObject({ kind: "system", id: "workflow-engine" });

    const runs = await WorkflowRun.find({ tenantId: TENANT_A }).lean();
    expect(runs.length).toBeGreaterThanOrEqual(1);
    expect(runs[0].status).toBe("success");
    expect(runs[0].stepResults).toHaveLength(2);
  });

  it("pauses at multi-level approval policy (with quorum=all), resumes on HTTP decide, and escalates overdue SLA", async () => {
    const policyRes = await createPolicyRoute(
      req("http://localhost/api/v2/workflows/approval-policies", {
        method: "POST",
        body: {
          key: "po.high_value",
          name: "High Value PO Approval",
          slaHours: 1,
          escalateTo: { role: "admin" },
          levels: [
            { level: 1, approvers: { role: "finance" }, quorum: 1, label: "Finance check" },
            {
              level: 2,
              when: { ">=": [{ var: "payload.amountMinor" }, 500_000] },
              approvers: { userIds: [String(FINANCE_ID), String(OPS_ID)] },
              quorum: "all",
              label: "Dual exec quorum",
            },
          ],
        },
      }),
    );
    expect(policyRes.status).toBe(201);

    const wf = await Workflow.create({
      tenantId: TENANT_A,
      key: "po-approval-chain",
      name: "PO Approval Chain",
      triggerType: "event",
      eventKey: "crm.quote.record_created",
      trigger: { event: "crm.quote.record_created" },
      steps: [
        { kind: "action", action: "set_context", args: { key: "stageOne", value: "done" } },
        { kind: "approval", policyKey: "po.high_value" },
        { kind: "agent", agentId: "buyer", args: { note: "Draft PO after approval" } },
        { kind: "action", action: "notify", args: { title: "PO Approved", message: "Proceeding" } },
      ],
      enabled: true,
      status: WORKFLOW_STATUS.LIVE,
      source: WORKFLOW_SOURCE.STUDIO,
      createdBy: ADMIN_ID,
    });

    const firstExec = await executeUnifiedWorkflow(wf, {
      payload: { amountMinor: 750_000, entity: "Quote", documentId: new mongoose.Types.ObjectId().toString() },
      trigger: "event:crm.quote.record_created",
      userId: String(OPS_ID),
    });

    expect(firstExec.status).toBe(WORKFLOW_RUN_STATUS.WAITING_APPROVAL);
    expect(firstExec.approvalRequestId).toBeDefined();

    // Cross-tenant isolation check: Tenant B admin gets 404 deciding Tenant A approval
    activeUser = { id: String(OTHER_USER_ID), tenantId: TENANT_B, role: "admin", name: "User B" };
    const crossTenantDecide = await decideApprovalRoute(
      req(`http://localhost/api/v2/workflows/approvals/${firstExec.approvalRequestId}/decide`, {
        method: "POST",
        body: { decision: "approved" },
      }),
      { params: Promise.resolve({ id: String(firstExec.approvalRequestId) }) },
    );
    expect(crossTenantDecide.status).toBe(404);

    // Non-approver Ops user cannot approve level 1 (finance)
    activeUser = { id: String(OPS_ID), tenantId: TENANT_A, role: "project", name: "Ops A" };
    const unauthDecide = await decideApprovalRoute(
      req(`http://localhost/api/v2/workflows/approvals/${firstExec.approvalRequestId}/decide`, {
        method: "POST",
        body: { decision: "approved" },
      }),
      { params: Promise.resolve({ id: String(firstExec.approvalRequestId) }) },
    );
    expect(unauthDecide.status).toBe(403);

    // Finance user approves level 1 -> advances to level 2 (quorum: "all" between FINANCE_ID and OPS_ID)
    activeUser = { id: String(FINANCE_ID), tenantId: TENANT_A, role: "finance", name: "Finance A" };
    const l1Res = await decideApprovalRoute(
      req(`http://localhost/api/v2/workflows/approvals/${firstExec.approvalRequestId}/decide`, {
        method: "POST",
        body: { decision: "approved", note: "Finance L1 ok" },
      }),
      { params: Promise.resolve({ id: String(firstExec.approvalRequestId) }) },
    );
    expect(l1Res.status).toBe(200);
    const l1Json = await l1Res.json();
    expect(l1Json.data.levelAdvanced).toBe(true);
    expect(l1Json.data.resolved).toBe(false);

    // Level 2 first vote (Finance) -> still waiting on Ops for quorum "all"
    const l2First = await decideAndResumeApproval({
      tenantId: TENANT_A,
      requestId: String(firstExec.approvalRequestId),
      userId: String(FINANCE_ID),
      userRole: "finance",
      decision: "approved",
    });
    expect(l2First.resolved).toBe(false);

    // Force dueAt past now and verify SLA escalation helper runs safely
    await PlatformApprovalRequest.updateOne(
      { _id: firstExec.approvalRequestId },
      { $set: { dueAt: new Date(Date.now() - 60_000) } },
    );
    const esc = await sweepOverdueApprovals(TENANT_A);
    expect(esc.escalated).toBe(1);

    // Level 2 second vote (Ops) -> quorum satisfied, workflow resumes & runs agent + notify steps
    const l2Second = await decideAndResumeApproval({
      tenantId: TENANT_A,
      requestId: String(firstExec.approvalRequestId),
      userId: String(OPS_ID),
      userRole: "project",
      decision: "approved",
    });
    expect(l2Second.resolved).toBe(true);
    expect(l2Second.workflowResult?.status).toBe(WORKFLOW_RUN_STATUS.SUCCESS);

    const proposal = await AiActionProposal.findOne({ tenantId: TENANT_A, "params.agentId": "buyer" }).lean();
    expect(proposal?.status).toBe("proposed");
    const notifCount = await CrmNotification.countDocuments({ tenantId: TENANT_A, title: "PO Approved" });
    expect(notifCount).toBe(1);
  });

  it("resumes waiting_event step cleanly when matching outbox event relays", async () => {
    const wf = await Workflow.create({
      tenantId: TENANT_A,
      key: "wait-for-move",
      name: "Wait For Stock Move",
      triggerType: "manual",
      trigger: { manual: true },
      steps: [
        { kind: "action", action: "set_context", args: { key: "started", value: true } },
        { kind: "wait", until: { event: "inventory.move.executed", match: { "payload.documentId": "M-100" } } },
        { kind: "action", action: "notify", args: { title: "Move Received", message: "Done" } },
      ],
      enabled: true,
      status: WORKFLOW_STATUS.LIVE,
      createdBy: ADMIN_ID,
    });

    const paused = await executeUnifiedWorkflow(wf, {
      payload: {},
      trigger: "manual",
      userId: String(ADMIN_ID),
    });
    expect(paused.status).toBe(WORKFLOW_RUN_STATUS.WAITING_EVENT);

    // Unrelated documentId does NOT wake run
    await enqueueBusinessEvent({
      tenantId: TENANT_A,
      eventKey: "inventory.move.executed",
      idempotencyKey: "move:other",
      payload: { version: 1, documentId: "M-999", occurredAt: new Date().toISOString() },
    });
    await runEventsRelay({ handlers: [workflowRelayHandler] });
    expect((await WorkflowRun.findById(paused.runId).lean())?.status).toBe(WORKFLOW_RUN_STATUS.WAITING_EVENT);

    // Matching documentId wakes and finishes run
    await enqueueBusinessEvent({
      tenantId: TENANT_A,
      eventKey: "inventory.move.executed",
      idempotencyKey: "move:target",
      payload: { version: 1, documentId: "M-100", occurredAt: new Date().toISOString() },
    });
    await runEventsRelay({ handlers: [workflowRelayHandler] });
    expect((await WorkflowRun.findById(paused.runId).lean())?.status).toBe(WORKFLOW_RUN_STATUS.SUCCESS);
    expect(await CrmNotification.countDocuments({ tenantId: TENANT_A, title: "Move Received" })).toBe(1);
  });

  it("dry-run replay runs up to last 20 matching business_events with zero DB mutations", async () => {
    const draftWf = await Workflow.create({
      tenantId: TENANT_A,
      key: "dry-run-draft",
      name: "Dry Run Draft",
      triggerType: "event",
      eventKey: "sales.invoice.posted",
      trigger: { event: "sales.invoice.posted" },
      status: WORKFLOW_STATUS.DRAFT,
      enabled: false,
      conditionsJsonLogic: { ">=": [{ var: "payload.amountMinor" }, 10_000] },
      steps: [
        { kind: "action", action: "notify", args: { title: "Big Invoice", message: "Alert" } },
        { kind: "approval", policyKey: "missing.policy.is.simulated" },
      ],
      createdBy: ADMIN_ID,
    });

    for (let i = 0; i < 24; i++) {
      await enqueueBusinessEvent({
        tenantId: TENANT_A,
        eventKey: "sales.invoice.posted",
        idempotencyKey: `inv:${i}`,
        payload: {
          version: 1,
          documentId: `INV-${i}`,
          amountMinor: i % 2 === 0 ? 20_000 : 1_000,
          occurredAt: new Date().toISOString(),
        },
      });
    }

    const res = await dryRunRoute(
      req(`http://localhost/api/v2/workflows/${draftWf._id}/dry-run`, { method: "POST" }),
      { params: Promise.resolve({ id: String(draftWf._id) }) },
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.replayedCount).toBe(20);
    expect(json.data.matchedCount).toBe(10);
    expect(await WorkflowRun.countDocuments({ tenantId: TENANT_A })).toBe(0);
    expect(await CrmNotification.countDocuments({ tenantId: TENANT_A })).toBe(0);
    expect(await PlatformApprovalRequest.countDocuments({ tenantId: TENANT_A })).toBe(0);

    // Sanity-check tenant isolation on workflow listing
    activeUser = { id: String(OTHER_USER_ID), tenantId: TENANT_B, role: "admin", name: "User B" };
    const listB = await (await listWorkflowsRoute(req("http://localhost/api/v2/workflows"))).json();
    expect(listB.data).toHaveLength(0);

    // Suppress unused import lint if dryRunReplayWorkflow was exercised via HTTP route
    const direct = await dryRunReplayWorkflow(draftWf, { tenantId: TENANT_A, limit: 5 });
    expect(direct.replayedCount).toBe(5);
  });
});

