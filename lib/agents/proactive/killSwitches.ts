import mongoose from "mongoose";
import connectDB from "@/lib/db";
import KillSwitch, { type IKillSwitch, type KillSwitchScope } from "@/models/ai/KillSwitch";
import AiWorkflowPolicy from "@/models/ai/AiWorkflowPolicy";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import Organization from "@/models/admin/Organization";
import PlatformApprovalPolicy, { PlatformApprovalRequest } from "@/models/platform/ApprovalPolicy";
import { appendAudit } from "@/lib/audit/chain";
import { runWithoutTenantContext } from "@/lib/db/tenantContext";
import { hasPermission } from "@/lib/platform/access/permissions";
import { AI_ATTENTION_STATUS, AI_FINDING_SEVERITY } from "@/lib/constants/statuses";
import { getAgent } from "@/lib/agents/registry";
import type { KernelActor } from "@/lib/kernel/types";

export const PLATFORM_KILL_TENANT = "__platform__";

export class KillSwitchError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "KillSwitchError";
  }
}

export interface FlipKillSwitchInput {
  tenantId: string;
  scope: KillSwitchScope;
  targetKey?: string;
  active: boolean;
  reason: string;
  actor: KernelActor;
  automaticTrip?: boolean;
}

/** PRD §70.8.5 "Tenant owner": the workspace's `Organization.ownerUserId`. */
async function isTenantOwner(tenantId: string, userId: string): Promise<boolean> {
  if (!mongoose.isValidObjectId(userId)) return false;
  return Boolean(await Organization.exists({ subdomain: tenantId, ownerUserId: new mongoose.Types.ObjectId(userId) }));
}

/** §70.8.5 who-can-flip table for a person (agents only trip switches on: automatic trips). */
async function assertMayFlip(tenantId: string, scope: KillSwitchScope, actor: KernelActor) {
  const financeAdmin = hasPermission(actor, "finance.ai.policy");
  const owner = actor.role === "owner" || (await isTenantOwner(tenantId, actor.id));
  const allowed = scope === "tenant" ? owner : scope === "detector" ? financeAdmin : owner || financeAdmin;
  if (!allowed) {
    const who = scope === "tenant" ? "the tenant owner" : scope === "detector" ? "a finance admin" : "the tenant owner or a finance admin";
    throw new KillSwitchError(403, "FORBIDDEN", `Only ${who} may change a ${scope} kill switch.`);
  }
}

export async function flipKillSwitch(input: FlipKillSwitchInput): Promise<IKillSwitch> {
  await connectDB();
  // PRD §70.8.5: only a person may re-enable (resume) after any manual or automatic trip.
  if (!input.active && input.actor.kind !== "user") {
    throw new KillSwitchError(403, "HUMAN_REQUIRED", "Only a human administrator may re-enable an agent kill switch.");
  }
  if (input.scope === "platform") {
    if (input.actor.kind !== "user" || input.actor.role !== "master-admin") {
      throw new KillSwitchError(403, "FORBIDDEN", "Only Aupulens on-call (master-admin) may request the platform kill switch.");
    }
    throw new KillSwitchError(
      422,
      "TWO_PERSON_REQUIRED",
      "The platform kill switch needs a second master-admin: request it, then another master-admin approves.",
    );
  }
  if (input.actor.kind === "user") await assertMayFlip(input.tenantId, input.scope, input.actor);
  return applyKillSwitch(input);
}

async function applyKillSwitch(
  input: FlipKillSwitchInput,
  opts: { secondaryActor?: KernelActor; session?: mongoose.ClientSession | null } = {},
): Promise<IKillSwitch> {
  const session = opts.session ?? null;
  const targetKey = (input.targetKey || (input.scope === "platform" || input.scope === "tenant" ? "*" : "")).trim();
  if (!targetKey) {
    throw new KillSwitchError(400, "BAD_REQUEST", `targetKey is required for ${input.scope} kill switch.`);
  }
  const effectiveTenant = input.scope === "platform" ? PLATFORM_KILL_TENANT : input.tenantId;
  const secondary = opts.secondaryActor;

  const now = new Date();
  const existing = await KillSwitch.findOne({ tenantId: effectiveTenant, scope: input.scope, targetKey }).session(session).lean<IKillSwitch | null>();

  const updateFields: Record<string, unknown> = input.active
    ? {
        active: true,
        automaticTrip: Boolean(input.automaticTrip),
        reason: input.reason || "Kill switch enabled",
        trippedBy: { kind: input.actor.kind, id: input.actor.id, ...(input.actor.name ? { name: input.actor.name } : {}) },
        trippedAt: now,
        ...(secondary ? { secondaryApprovedBy: { id: secondary.id, ...(secondary.name ? { name: secondary.name } : {}) } } : {}),
      }
    : {
        active: false,
        resumedBy: { id: input.actor.id, ...(input.actor.name ? { name: input.actor.name } : {}) },
        resumedAt: now,
      };

  const doc = await KillSwitch.findOneAndUpdate(
    { tenantId: effectiveTenant, scope: input.scope, targetKey },
    { $set: updateFields },
    { upsert: true, new: true, setDefaultsOnInsert: true, session },
  );

  // Synchronize AiWorkflowPolicy pause/enable state for seamless enforcement across PLT-14 + runtime.
  if (input.scope === "tenant" || input.scope === "agent") {
    const resolvedId = input.scope === "agent" ? (getAgent(targetKey)?.id ?? targetKey) : "tenant";
    if (resolvedId && targetKey !== "posting_agents") {
      await AiWorkflowPolicy.findOneAndUpdate(
        { tenantId: input.tenantId, workflowId: resolvedId },
        {
          $set: {
            paused: input.active,
            ...(input.active ? { pausedReason: input.reason, pausedAt: now } : {}),
            changedBy: input.actor.id,
            changedAt: now,
          },
          ...(!input.active ? { $unset: { pausedReason: 1, pausedAt: 1 } } : {}),
        },
        { upsert: true, session },
      );
    }
  }

  await appendAudit({
    tenantId: effectiveTenant,
    objectType: "ai.kill_switch",
    objectId: doc._id,
    docNumber: `${input.scope}:${targetKey}`,
    action: input.active ? "kill_switch.trip" : "kill_switch.resume",
    fromState: existing?.active ? "active" : "inactive",
    toState: input.active ? "active" : "inactive",
    actor: { kind: input.actor.kind, id: input.actor.id, ...(input.actor.name ? { name: input.actor.name } : {}) },
    ...(secondary ? { after: { approvedBy: { kind: secondary.kind, id: secondary.id, name: secondary.name } } } : {}),
    reason: input.reason,
    session,
  });

  const attentionDedupe = `kill-switch:${input.scope}:${targetKey}`;
  if (input.active) {
    await AiAttentionItem.findOneAndUpdate(
      { tenantId: effectiveTenant, dedupeKey: attentionDedupe },
      {
        $set: {
          tenantId: effectiveTenant,
          workflowId: "books-health",
          kind: "exception",
          module: "finance",
          severity: "critical",
          priority: AI_FINDING_SEVERITY.CRITICAL,
          state: "open",
          status: AI_ATTENTION_STATUS.OPEN,
          what: `Kill switch tripped (${input.scope}: ${targetKey})`,
          why: input.reason,
          subject: { type: "kill_switch", id: String(doc._id), label: `${input.scope}:${targetKey}` },
          evidence: [{ kind: "record", ref: String(doc._id), label: `KillSwitch ${input.scope}:${targetKey}` }],
          createdBy: { kind: input.actor.kind, id: input.actor.id },
        },
        $unset: { resolvedAt: 1 },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true, session },
    );
  } else {
    await AiAttentionItem.updateMany(
      { tenantId: effectiveTenant, dedupeKey: attentionDedupe, status: AI_ATTENTION_STATUS.OPEN },
      { $set: { state: "done", status: AI_ATTENTION_STATUS.RESOLVED, resolvedAt: now } },
      { session },
    );
  }

  return doc;
}

export const PLATFORM_KILL_POLICY_KEY = "ai.kill_switch.platform.two_person";
const PLATFORM_KILL_DOC_TYPE = "ai.kill_switch.platform";

function assertMasterAdmin(actor: KernelActor) {
  if (actor.kind !== "user" || actor.role !== "master-admin") {
    throw new KillSwitchError(403, "FORBIDDEN", "Only Aupulens on-call (master-admin) may act on the platform kill switch.");
  }
}

/**
 * §70.8.5 Platform (all tenants): "Aupulens on-call, two-person". Step 1: one master-admin requests the
 * change; nothing is switched until a different, signed-in master-admin approves (`decidePlatformKillSwitch`).
 */
export async function requestPlatformKillSwitch(input: { active: boolean; reason: string; actor: KernelActor }) {
  assertMasterAdmin(input.actor);
  // Platform requests and policy live under PLATFORM_KILL_TENANT, not the caller's workspace.
  return runWithoutTenantContext(() => requestPlatformKillSwitchUnscoped(input));
}

async function requestPlatformKillSwitchUnscoped(input: { active: boolean; reason: string; actor: KernelActor }) {
  await connectDB();
  const reason = input.reason?.trim();
  if (!reason) throw new KillSwitchError(400, "REASON_REQUIRED", "A reason is required for the platform kill switch.");
  const pending = await PlatformApprovalRequest.findOne({ tenantId: PLATFORM_KILL_TENANT, docType: PLATFORM_KILL_DOC_TYPE, status: "pending" });
  if (pending) {
    if (Boolean(pending.contextSnapshot?.active) === input.active) return pending;
    throw new KillSwitchError(409, "REQUEST_PENDING", "Another platform kill switch request is waiting for its second approver.");
  }
  await PlatformApprovalPolicy.findOneAndUpdate(
    { tenantId: PLATFORM_KILL_TENANT, key: PLATFORM_KILL_POLICY_KEY },
    {
      $setOnInsert: {
        tenantId: PLATFORM_KILL_TENANT,
        key: PLATFORM_KILL_POLICY_KEY,
        name: "Two-person platform kill switch",
        docType: PLATFORM_KILL_DOC_TYPE,
        slaHours: 1,
        createdBy: input.actor.id,
        levels: [{ name: "Second on-call approver", order: 1, approvers: { role: "master-admin" }, quorum: 1 }],
      },
      $set: { enabled: true },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  const { createApprovalRequestForPolicy } = await import("@/lib/workflows/approvals");
  const created = await createApprovalRequestForPolicy({
    tenantId: PLATFORM_KILL_TENANT,
    policyKey: PLATFORM_KILL_POLICY_KEY,
    requestedBy: input.actor.id,
    docType: PLATFORM_KILL_DOC_TYPE,
    docId: "platform:*",
    subjectLabel: `Platform kill switch ${input.active ? "on" : "off"}`,
    context: { active: input.active, reason },
  });
  if (!created.request) throw new KillSwitchError(500, "POLICY_ERROR", "Could not create the platform kill switch request.");
  return created.request;
}

/** Step 2: a different master-admin decides; on approval the switch changes in the same transaction. */
export async function decidePlatformKillSwitch(input: {
  requestId: string;
  decision: "approve" | "reject";
  actor: KernelActor;
  note?: string;
}): Promise<{ request: unknown; killSwitch: IKillSwitch | null }> {
  assertMasterAdmin(input.actor);
  return runWithoutTenantContext(() => decidePlatformKillSwitchUnscoped(input));
}

async function decidePlatformKillSwitchUnscoped(input: {
  requestId: string;
  decision: "approve" | "reject";
  actor: KernelActor;
  note?: string;
}): Promise<{ request: unknown; killSwitch: IKillSwitch | null }> {
  await connectDB();
  if (!mongoose.isValidObjectId(input.requestId)) throw new KillSwitchError(404, "NOT_FOUND", "Platform kill switch request not found.");
  const req = await PlatformApprovalRequest.findOne({ _id: input.requestId, tenantId: PLATFORM_KILL_TENANT, docType: PLATFORM_KILL_DOC_TYPE });
  if (!req) throw new KillSwitchError(404, "NOT_FOUND", "Platform kill switch request not found.");
  if (req.status !== "pending") throw new KillSwitchError(409, "ALREADY_DECIDED", `The request is already "${req.status}".`);
  if (input.decision === "approve" && String(req.requestedBy) === String(input.actor.id)) {
    throw new KillSwitchError(403, "SOD_VIOLATION", "The master-admin who requested the platform kill switch cannot approve it.");
  }
  const { decideApprovalRequest } = await import("@/lib/workflows/approvals");
  const { runFinancialTransaction } = await import("@/lib/accounting/financialTransaction");
  return runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    const decided = await decideApprovalRequest({
      tenantId: PLATFORM_KILL_TENANT,
      requestId: String(req._id),
      userId: input.actor.id,
      userRole: input.actor.role,
      decision: input.decision === "approve" ? "approved" : "rejected",
      note: input.note,
      session,
    });
    if (decided.request.status !== "approved") return { request: decided.request, killSwitch: null };
    const ctx = (req.contextSnapshot ?? {}) as { active?: boolean; reason?: string };
    const killSwitch = await applyKillSwitch(
      {
        tenantId: PLATFORM_KILL_TENANT,
        scope: "platform",
        targetKey: "*",
        active: Boolean(ctx.active),
        reason: String(ctx.reason ?? "Platform kill switch"),
        actor: { kind: "user", id: String(req.requestedBy), role: "master-admin" },
      },
      { secondaryActor: input.actor, session },
    );
    return { request: decided.request, killSwitch };
  });
}

export interface KillSwitchCheckContext {
  agentId?: string;
  actionClass?: string;
  detectorId?: string;
  isPosting?: boolean;
}

export async function isKilled(
  tenantId: string,
  ctx: KillSwitchCheckContext = {},
): Promise<{ killed: boolean; scope?: KillSwitchScope; targetKey?: string; reason?: string; docId?: string }> {
  await connectDB();
  const canonicalAgent = ctx.agentId ? (getAgent(ctx.agentId)?.id ?? ctx.agentId) : undefined;
  const orConds: Array<Record<string, unknown>> = [
    { tenantId: PLATFORM_KILL_TENANT, scope: "platform", active: true },
    { tenantId, scope: "tenant", targetKey: "*", active: true },
  ];
  if (ctx.isPosting) {
    orConds.push({ tenantId, scope: "tenant", targetKey: "posting_agents", active: true });
  }
  if (canonicalAgent) {
    orConds.push({ tenantId, scope: "agent", targetKey: canonicalAgent, active: true });
  }
  if (ctx.actionClass) {
    orConds.push({ tenantId, scope: "action_class", targetKey: ctx.actionClass, active: true });
  }
  if (ctx.detectorId) {
    orConds.push({ tenantId, scope: "detector", targetKey: ctx.detectorId, active: true });
  }

  // Platform rows live under PLATFORM_KILL_TENANT: read outside the request's tenant pin, or they never match.
  const hits = await runWithoutTenantContext(() => KillSwitch.find({ $or: orConds }).lean<IKillSwitch[]>().exec());
  if (hits.length === 0) return { killed: false };
  const top =
    hits.find((h) => h.scope === "platform") ??
    hits.find((h) => h.scope === "tenant") ??
    hits.find((h) => h.scope === "agent") ??
    hits.find((h) => h.scope === "action_class") ??
    hits[0];
  return { killed: true, scope: top.scope, targetKey: top.targetKey, reason: top.reason, docId: String(top._id) };
}

/** Action classes of the agents' own auto-posts: an `action_class` switch on one stops the auto-post; the agent still proposes. */
export const AUTO_POST_ACTION_CLASS = {
  apBill: "ap.bill.auto_post",
  expense: "expense.auto_post",
  bankMatch: "bank.auto_match",
} as const;

/**
 * GT-PRA-04 / §70.8.5: checked before any agent posts on its own. Covers platform, tenant, the DET-13
 * `posting_agents` trip, the agent and the action class. Returns a checkpoint reason, or null when nothing is on.
 */
export async function postingKillReason(tenantId: string, agentId: string, actionClass: string): Promise<string | null> {
  const k = await isKilled(tenantId, { agentId, isPosting: true, actionClass });
  return k.killed ? `kill switch ${k.scope}:${k.targetKey}` : null;
}

export async function listKillSwitches(tenantId: string) {
  await connectDB();
  return runWithoutTenantContext(() =>
    KillSwitch.find({
      $or: [{ tenantId }, { tenantId: PLATFORM_KILL_TENANT, scope: "platform" }],
    })
      .sort({ active: -1, updatedAt: -1 })
      .lean<IKillSwitch[]>()
      .exec(),
  );
}

