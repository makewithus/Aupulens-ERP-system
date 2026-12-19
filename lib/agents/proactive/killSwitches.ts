import mongoose from "mongoose";
import connectDB from "@/lib/db";
import KillSwitch, { type IKillSwitch, type KillSwitchScope } from "@/models/ai/KillSwitch";
import AiWorkflowPolicy from "@/models/ai/AiWorkflowPolicy";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import DocumentAudit from "@/models/shared/DocumentAudit";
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
  secondaryActor?: KernelActor;
  automaticTrip?: boolean;
}

export async function flipKillSwitch(input: FlipKillSwitchInput): Promise<IKillSwitch> {
  await connectDB();
  const targetKey = (input.targetKey || (input.scope === "platform" || input.scope === "tenant" ? "*" : "")).trim();
  if (!targetKey) {
    throw new KillSwitchError(400, "BAD_REQUEST", `targetKey is required for ${input.scope} kill switch.`);
  }
  const effectiveTenant = input.scope === "platform" ? PLATFORM_KILL_TENANT : input.tenantId;

  // PRD §70.8.5: only a person may re-enable (resume) after any manual or automatic trip.
  if (!input.active && input.actor.kind !== "user") {
    throw new KillSwitchError(403, "HUMAN_REQUIRED", "Only a human administrator may re-enable an agent kill switch.");
  }

  if (input.scope === "platform") {
    if (input.actor.kind !== "user" || !hasPermission(input.actor, "finance.ai.policy")) {
      throw new KillSwitchError(403, "FORBIDDEN", "Platform kill switch requires admin permission.");
    }
    if (!input.secondaryActor || input.secondaryActor.kind !== "user" || input.secondaryActor.id === input.actor.id) {
      throw new KillSwitchError(422, "TWO_PERSON_REQUIRED", "Platform kill switch requires two distinct human approvers.");
    }
    if (!hasPermission(input.secondaryActor, "finance.ai.policy")) {
      throw new KillSwitchError(403, "FORBIDDEN", "Second approver lacks admin permission for platform kill switch.");
    }
  } else if (input.actor.kind === "user" && !hasPermission(input.actor, "finance.ai.policy") && input.actor.role !== "owner") {
    throw new KillSwitchError(403, "FORBIDDEN", "Owner or finance admin permission required to change kill switch.");
  }

  const now = new Date();
  const existing = await KillSwitch.findOne({ tenantId: effectiveTenant, scope: input.scope, targetKey }).lean<IKillSwitch | null>();

  const updateFields: Record<string, unknown> = input.active
    ? {
        active: true,
        automaticTrip: Boolean(input.automaticTrip),
        reason: input.reason || "Kill switch enabled",
        trippedBy: { kind: input.actor.kind, id: input.actor.id, ...(input.actor.name ? { name: input.actor.name } : {}) },
        trippedAt: now,
        ...(input.secondaryActor
          ? { secondaryApprovedBy: { id: input.secondaryActor.id, ...(input.secondaryActor.name ? { name: input.secondaryActor.name } : {}) } }
          : {}),
      }
    : {
        active: false,
        resumedBy: { id: input.actor.id, ...(input.actor.name ? { name: input.actor.name } : {}) },
        resumedAt: now,
      };

  const doc = await KillSwitch.findOneAndUpdate(
    { tenantId: effectiveTenant, scope: input.scope, targetKey },
    { $set: updateFields },
    { upsert: true, new: true, setDefaultsOnInsert: true },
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
        { upsert: true },
      );
    }
  }

  await DocumentAudit.create({
    tenantId: input.tenantId,
    docType: "ai.kill_switch",
    docId: doc._id,
    docNumber: `${input.scope}:${targetKey}`,
    action: input.active ? "kill_switch.trip" : "kill_switch.resume",
    fromState: existing?.active ? "active" : "inactive",
    toState: input.active ? "active" : "inactive",
    actor: { kind: input.actor.kind, id: input.actor.id, ...(input.actor.name ? { name: input.actor.name } : {}) },
    ...(input.secondaryActor ? { approvedBy: { kind: input.secondaryActor.kind, id: input.secondaryActor.id, name: input.secondaryActor.name } } : {}),
    reason: input.reason,
  });

  const attentionDedupe = `kill-switch:${input.scope}:${targetKey}`;
  if (input.active) {
    await AiAttentionItem.findOneAndUpdate(
      { tenantId: input.tenantId, dedupeKey: attentionDedupe },
      {
        $set: {
          tenantId: input.tenantId,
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
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
  } else {
    await AiAttentionItem.updateMany(
      { tenantId: input.tenantId, dedupeKey: attentionDedupe, status: AI_ATTENTION_STATUS.OPEN },
      { $set: { state: "done", status: AI_ATTENTION_STATUS.RESOLVED, resolvedAt: now } },
    );
  }

  return doc;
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

  const hits = await KillSwitch.find({ $or: orConds }).lean<IKillSwitch[]>();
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
  return KillSwitch.find({
    $or: [{ tenantId }, { tenantId: PLATFORM_KILL_TENANT, scope: "platform" }],
  })
    .sort({ active: -1, updatedAt: -1 })
    .lean<IKillSwitch[]>();
}

