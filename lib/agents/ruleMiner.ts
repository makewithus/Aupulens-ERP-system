import { createHash } from "node:crypto";
import mongoose from "mongoose";
import DocumentAudit from "@/models/shared/DocumentAudit";
import AiActionProposal from "@/models/ai/AiActionProposal";
import Workflow, { WORKFLOW_SOURCE, WORKFLOW_STATUS } from "@/models/studio/Workflow";
import { AI_ACTION_STATUS } from "@/lib/constants/statuses";
import type { KernelActor } from "@/lib/kernel/types";
import { AgentError } from "./proposals";

/**
 * PLT-14 rule-miner (Cross-module 03 p. 16, D42): when an agent made the same decision (same
 * `agent.decision.key` on its doc_audits rows) at least 20 times with no undo and no rejected
 * checkpoint, propose a deterministic P5 workflow (draft, source `agent_suggested`, key `mined:…`).
 * An admin approves it once; from then on the workflow engine runs it without a model.
 */

export const MINER_MIN_DECISIONS = 20;
const LOOKBACK_MS = 90 * 86_400_000;

export async function mineRules(tenantId: string) {
  const groups = await DocumentAudit.aggregate<{
    _id: { agentId: string; docType: string; action: string; key: string };
    count: number; ids: mongoose.Types.ObjectId[]; trigger: string; when: unknown; ownerId: string;
  }>([
    // Transitions only: a create needs a data template, which a decision key does not carry.
    { $match: { tenantId, "agent.decision.key": { $exists: true }, action: { $ne: "create" }, undoOf: { $exists: false }, createdAt: { $gte: new Date(Date.now() - LOOKBACK_MS) } } },
    { $group: {
      _id: { agentId: "$agent.agentId", docType: "$docType", action: "$action", key: "$agent.decision.key" },
      count: { $sum: 1 }, ids: { $push: "$_id" }, trigger: { $last: "$agent.decision.trigger" }, when: { $last: "$agent.decision.when" }, ownerId: { $last: "$agent.accountableOwnerId" },
    } },
    { $match: { count: { $gte: MINER_MIN_DECISIONS } } },
  ]);

  const proposed: string[] = [];
  for (const g of groups) {
    const { agentId, docType, action, key } = g._id;
    if (!g.trigger) continue;
    if (await DocumentAudit.exists({ tenantId, undoOf: { $in: g.ids } })) continue;
    if (await AiActionProposal.exists({ tenantId, agentId, status: AI_ACTION_STATUS.REJECTED, "preview.autonomy.agentAudit.decision.key": key })) continue;
    const wfKey = `mined:${agentId}:${createHash("sha256").update(`${docType}|${action}|${key}`).digest("hex").slice(0, 16)}`;
    const res = await Workflow.updateOne(
      { tenantId, key: wfKey },
      { $setOnInsert: {
        tenantId, key: wfKey, name: `Rule from ${agentId}: ${key}`.slice(0, 200),
        description: `Mined from ${g.count} identical ${agentId} decisions with no reversals (${docType} → ${action}).`,
        triggerType: "event", eventKey: g.trigger, trigger: { event: g.trigger }, conditions: [], conditionsJsonLogic: g.when ?? undefined,
        // docId comes from the event payload's documentId (engine resolveDocRef).
        steps: [{ kind: "action", action: "transition", args: { docType, action } }],
        status: WORKFLOW_STATUS.DRAFT, enabled: false, source: WORKFLOW_SOURCE.AGENT_SUGGESTED,
        createdBy: mongoose.isValidObjectId(g.ownerId) ? new mongoose.Types.ObjectId(g.ownerId) : new mongoose.Types.ObjectId("000000000000000000000000"),
      } },
      { upsert: true },
    );
    if (res.upsertedCount) proposed.push(wfKey);
  }
  return { groups: groups.length, proposed };
}

/** POST /api/v2/rules/proposed/{id}/approve: the mined rule goes live in P5; audited. */
export async function approveMinedRule(tenantId: string, id: string, actor: KernelActor) {
  if (!mongoose.isValidObjectId(id)) throw new AgentError("NOT_FOUND", 404, "Proposed rule not found.");
  const wf = await Workflow.findOneAndUpdate(
    { _id: id, tenantId, source: WORKFLOW_SOURCE.AGENT_SUGGESTED, key: /^mined:/, status: WORKFLOW_STATUS.DRAFT },
    { $set: { status: WORKFLOW_STATUS.LIVE, enabled: true } },
    { new: true },
  ).lean<Record<string, any> | null>();
  if (!wf) throw new AgentError("NOT_FOUND", 404, "Proposed rule not found or already decided.");
  await DocumentAudit.create({
    tenantId, docType: "workflow.rule", docId: wf._id, docNumber: wf.key, action: "approve", fromState: WORKFLOW_STATUS.DRAFT, toState: WORKFLOW_STATUS.LIVE,
    actor: { kind: actor.kind, id: actor.id, ...(actor.name ? { name: actor.name } : {}) }, changedFields: ["status", "enabled"],
  });
  return wf;
}
