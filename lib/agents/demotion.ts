import mongoose from "mongoose";
import connectDB from "@/lib/db";
import AiWorkflowPolicy from "@/models/ai/AiWorkflowPolicy";
import AiActionProposal from "@/models/ai/AiActionProposal";
import JournalEntry from "@/models/finance/JournalEntry";
import DocumentAudit from "@/models/shared/DocumentAudit";
import { appendAudit } from "@/lib/audit/chain";
import { raiseAttention } from "@/lib/agents/proposals";
import { getAgent } from "@/lib/agents/registry";
import { AI_AUTONOMY_LEVEL } from "@/lib/constants/statuses";
import { trackEvent, trackMetric } from "@/lib/platform/telemetry";

export const WEEKLY_SAMPLE_WINDOW_DAYS = 7;
export const WEEKLY_SAMPLE_MIN_COUNT = 5;
export const WEEKLY_SAMPLE_MAX_COUNT = 50;
export const WEEKLY_SAMPLE_MAX_REVERSAL_RATE = 0.05;

export const RUBBER_STAMP_MIN_COUNT = 5;
/** EXP-AT-006 / EXP-HIL-003: 10 bills approved in < 30s (< 3,000 ms avg) indicates rushed bulk approval. */
export const RUBBER_STAMP_MAX_AVG_REVIEW_MS = 3000;

function istDay(d = new Date()): string {
  return new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}

/** Deterministic evenly spaced / hash-sorted selection of weekly autonomous actions for audit sampling. */
function selectWeeklySample<T extends { _id: unknown }>(rows: T[], limit: number): T[] {
  if (rows.length <= limit) return rows;
  const sorted = [...rows].sort((a, b) => String(a._id).localeCompare(String(b._id)));
  const stride = sorted.length / limit;
  const picked: T[] = [];
  for (let i = 0; i < limit; i++) {
    const idx = Math.min(sorted.length - 1, Math.floor(i * stride));
    picked.push(sorted[idx]);
  }
  return picked;
}

export interface WeeklySampleAgentResult {
  agentId: string;
  totalAutonomous: number;
  sampledCount: number;
  reversalCount: number;
  reversalRate: number;
  demoted: boolean;
  reason?: string;
}

/**
 * EXP-AT-010: Weekly reversal sampling check. Samples autonomous agent actions from the last 7 days;
 * if the sampled reversal/undo rate exceeds `maxReversalRate` (default 5%), automatically demotes
 * the agent back to human-approves (`maxAutonomyLevel: "recommend"`, `checkpoint: "always"`,
 * `mode: "agent_checkpoint"`, `paused: true`), writes a tamper-evident `DocumentAudit` row, and
 * raises a critical Finance Inbox alert.
 */
export async function evaluateWeeklyAgentSample(
  tenantId: string,
  options: {
    agentId?: string;
    windowDays?: number;
    minSample?: number;
    maxSample?: number;
    maxReversalRate?: number;
    now?: Date;
  } = {},
): Promise<{ evaluatedAgents: WeeklySampleAgentResult[]; demotedAgentIds: string[] }> {
  await connectDB();

  const now = options.now ?? new Date();
  const windowDays = options.windowDays ?? WEEKLY_SAMPLE_WINDOW_DAYS;
  const minSample = options.minSample ?? WEEKLY_SAMPLE_MIN_COUNT;
  const maxSample = options.maxSample ?? WEEKLY_SAMPLE_MAX_COUNT;
  const maxReversalRate = options.maxReversalRate ?? WEEKLY_SAMPLE_MAX_REVERSAL_RATE;
  const since = new Date(now.getTime() - windowDays * 24 * 60 * 60_000);

  const query: Record<string, unknown> = {
    tenantId,
    "agent.autonomous": true,
    undoOf: { $exists: false },
    createdAt: { $gte: since, $lte: now },
  };
  if (options.agentId) {
    query["agent.agentId"] = options.agentId;
  }

  const autonomousRows = await DocumentAudit.find(query)
    .select("_id docType docId agent createdAt")
    .lean<Array<{ _id: unknown; docType: string; docId: unknown; agent?: { agentId?: string } }>>();

  if (autonomousRows.length === 0) {
    return { evaluatedAgents: [], demotedAgentIds: [] };
  }

  // Group autonomous audits by agentId.
  const byAgent = new Map<string, typeof autonomousRows>();
  for (const row of autonomousRows) {
    const aid = row.agent?.agentId;
    if (!aid) continue;
    const list = byAgent.get(aid) ?? [];
    list.push(row);
    byAgent.set(aid, list);
  }

  const allIds = autonomousRows.map((r) => r._id);
  const undoRows = await DocumentAudit.find({ tenantId, undoOf: { $in: allIds } })
    .select("undoOf")
    .lean<Array<{ undoOf: unknown }>>();
  const undoneAuditIds = new Set(undoRows.map((u) => String(u.undoOf)));

  // Also detect posted journals marked `isReversed` directly (defense in depth for manual reversals).
  const journalDocIds = autonomousRows
    .filter((r) => r.docType === "finance.journal" || r.docType === "JournalEntry")
    .map((r) => r.docId)
    .filter(Boolean);
  const reversedJournalIds = new Set<string>();
  if (journalDocIds.length > 0) {
    const revJournals = await JournalEntry.find({
      tenantId,
      _id: { $in: journalDocIds },
      isReversed: true,
    })
      .select("_id")
      .lean<Array<{ _id: unknown }>>();
    for (const j of revJournals) reversedJournalIds.add(String(j._id));
  }

  const evaluatedAgents: WeeklySampleAgentResult[] = [];
  const demotedAgentIds: string[] = [];

  for (const [agentId, rows] of byAgent.entries()) {
    const sampled = selectWeeklySample(rows, Math.min(maxSample, rows.length));
    let reversalCount = 0;
    for (const s of sampled) {
      const isUndone = undoneAuditIds.has(String(s._id));
      const isReversedJournal =
        (s.docType === "finance.journal" || s.docType === "JournalEntry") &&
        reversedJournalIds.has(String(s.docId));
      if (isUndone || isReversedJournal) reversalCount += 1;
    }

    const reversalRate = sampled.length > 0 ? reversalCount / sampled.length : 0;
    let demoted = false;
    let reason: string | undefined;

    if (sampled.length >= minSample && reversalRate > maxReversalRate) {
      const before = await AiWorkflowPolicy.findOne({ tenantId, workflowId: agentId }).lean<{
        maxAutonomyLevel?: string;
        mode?: string;
        policyVersion?: number;
      } | null>();
      const pctLabel = `${(reversalRate * 100).toFixed(1)}%`;
      reason = `Weekly reversal rate ${pctLabel} (${reversalCount}/${sampled.length}) exceeded ${(maxReversalRate * 100).toFixed(1)}% threshold`;

      const updatedPolicy = await AiWorkflowPolicy.findOneAndUpdate(
        { tenantId, workflowId: agentId },
        {
          $set: {
            workflowId: agentId,
            agentId,
            maxAutonomyLevel: AI_AUTONOMY_LEVEL.RECOMMEND,
            autonomyLevel: AI_AUTONOMY_LEVEL.RECOMMEND,
            checkpoint: "always",
            mode: "agent_checkpoint",
            paused: true,
            pausedReason: reason,
            pausedAt: now,
            changedBy: "system:weekly-reversal-sampling",
            changedAt: now,
          },
          $inc: { policyVersion: 1 },
        },
        { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
      ).lean<{ _id?: unknown; policyVersion?: number } | null>();

      demoted = true;
      demotedAgentIds.push(agentId);

      await appendAudit({
        tenantId,
        objectType: "ai.policy",
        objectId: (updatedPolicy?._id as mongoose.Types.ObjectId) ?? new mongoose.Types.ObjectId(),
        docNumber: agentId,
        action: "policy.auto_demote",
        fromState: before?.mode ?? before?.maxAutonomyLevel ?? "autonomous",
        toState: "recommend",
        actor: { kind: "system", id: "weekly-reversal-sampling", name: "Weekly Reversal Sampler" },
        reasonCode: "WEEKLY_REVERSAL_RATE_EXCEEDED",
        after: {
          agentId,
          sampledCount: sampled.length,
          reversalCount,
          reversalRate,
          threshold: maxReversalRate,
          windowDays,
        },
      }).catch(() => undefined);

      if (getAgent(agentId)) {
        await raiseAttention({
          tenantId,
          agentId,
          kind: "anomaly",
          severity: "critical",
          dedupeKey: `weekly-demotion:${agentId}:${istDay(now)}`,
          title: `${agentId} demoted to person-approves`,
          why: `${reason}. Autonomous actions are paused pending review.`,
          subject: { type: "AiWorkflowPolicy", id: agentId, label: agentId },
          assignee: { role: "finance" },
          evidence: [{ label: `Sampled ${sampled.length}, reversed ${reversalCount} (${pctLabel})`, ref: agentId }],
        }).catch(() => undefined);
      }

      await trackEvent("agent.weekly_demotion", {
        tenantId,
        agentId,
        reversalCount: String(reversalCount),
        sampledCount: String(sampled.length),
      }).catch(() => undefined);
    }

    evaluatedAgents.push({
      agentId,
      totalAutonomous: rows.length,
      sampledCount: sampled.length,
      reversalCount,
      reversalRate,
      demoted,
      reason,
    });
  }

  return { evaluatedAgents, demotedAgentIds };
}

export interface RubberStampApprovalInput {
  proposalId: string;
  decision: string;
  ok: boolean;
  reviewMs?: number;
  editCount?: number;
  edited?: boolean;
}

/**
 * EXP-HIL-003 / EXP-AT-006: Detects rapid zero-edit bulk approvals (rubber-stamping)
 * when >= 5 proposals are approved with average review time < 3000 ms (e.g. 10 in <30s) and zero edits,
 * raising an `AiAttentionItem` flag + `DocumentAudit` record while ignoring deliberate reviews.
 */
export async function detectAndFlagRubberStamps(input: {
  tenantId: string;
  actorId: string;
  actorRole?: string;
  agentId?: string;
  approvals: RubberStampApprovalInput[];
  fallbackAvgMs?: number;
  minBatchSize?: number;
  maxAvgReviewMs?: number;
}): Promise<{
  flagged: boolean;
  attentionItemId?: string;
  approvedCount: number;
  avgReviewMs: number | null;
  editedCount: number;
}> {
  await connectDB();

  const minBatchSize = input.minBatchSize ?? RUBBER_STAMP_MIN_COUNT;
  const maxAvgReviewMs = input.maxAvgReviewMs ?? RUBBER_STAMP_MAX_AVG_REVIEW_MS;

  const approved = input.approvals.filter((a) => a.ok && a.decision === "approve");
  const editedCount = approved.filter((a) => Boolean(a.edited) || (a.editCount ?? 0) > 0).length;

  if (approved.length < minBatchSize || editedCount > 0) {
    return {
      flagged: false,
      approvedCount: approved.length,
      avgReviewMs: null,
      editedCount,
    };
  }

  let reviewTimes = approved
    .map((a) => a.reviewMs)
    .filter((ms): ms is number => typeof ms === "number" && Number.isFinite(ms) && ms >= 0);

  if (reviewTimes.length === 0) {
    const validIds = approved
      .map((a) => a.proposalId)
      .filter((id) => mongoose.isValidObjectId(id));
    if (validIds.length > 0) {
      const stored = await AiActionProposal.find({
        tenantId: input.tenantId,
        _id: { $in: validIds },
      })
        .select("humanReviewMs editCount")
        .lean<Array<{ humanReviewMs?: number; editCount?: number }>>();
      if (stored.some((p) => (p.editCount ?? 0) > 0)) {
        return {
          flagged: false,
          approvedCount: approved.length,
          avgReviewMs: null,
          editedCount: stored.filter((p) => (p.editCount ?? 0) > 0).length,
        };
      }
      reviewTimes = stored
        .map((p) => p.humanReviewMs)
        .filter((ms): ms is number => typeof ms === "number" && Number.isFinite(ms) && ms >= 0);
    }
  }

  const avgReviewMs =
    reviewTimes.length > 0
      ? Math.round(reviewTimes.reduce((sum, ms) => sum + ms, 0) / reviewTimes.length)
      : input.fallbackAvgMs ?? null;

  if (avgReviewMs === null || avgReviewMs >= maxAvgReviewMs) {
    return {
      flagged: false,
      approvedCount: approved.length,
      avgReviewMs,
      editedCount: 0,
    };
  }

  const resolvedAgentId =
    input.agentId && getAgent(input.agentId) ? input.agentId : "close-manager";
  const dedupeSuffix = `${input.actorId}:${istDay()}`;

  const item = await raiseAttention({
    tenantId: input.tenantId,
    agentId: resolvedAgentId,
    kind: "anomaly",
    severity: "warn",
    dedupeKey: `rubber-stamp:${dedupeSuffix}`,
    title: `Fast bulk approval detected (${approved.length} items, ${avgReviewMs}ms avg)`,
    why: `${approved.length} proposals were bulk-approved with 0 edits at an average review time of ${avgReviewMs}ms (< ${maxAvgReviewMs}ms threshold). Verify items were genuinely reviewed (EXP-HIL-003).`,
    subject: {
      type: "User",
      id: input.actorId,
      label: input.actorRole ? `${input.actorRole}:${input.actorId}` : input.actorId,
    },
    assignee: { role: "admin" },
    evidence: approved.slice(0, 5).map((a) => ({
      label: `Proposal ${a.proposalId}`,
      ref: a.proposalId,
    })),
  });

  await appendAudit({
    tenantId: input.tenantId,
    objectType: "ai.hil_guard",
    objectId: new mongoose.Types.ObjectId(),
    docNumber: input.actorId,
    action: "hil.rubber_stamp_flagged",
    fromState: "bulk_decide",
    toState: "flagged",
    actor: { kind: "system", id: "exp-hil-003", name: "HIL Rubber-Stamp Guard" },
    reasonCode: "RUBBER_STAMP_BULK_APPROVAL",
    after: {
      actorId: input.actorId,
      approvedCount: approved.length,
      avgReviewMs,
      editedCount: 0,
      proposalIds: approved.map((a) => a.proposalId),
    },
  }).catch(() => undefined);

  await trackMetric("human.rubber_stamp.flagged", 1, {
    tenantId: input.tenantId,
    approvedCount: String(approved.length),
  }).catch(() => undefined);

  return {
    flagged: true,
    attentionItemId: String(item._id),
    approvedCount: approved.length,
    avgReviewMs,
    editedCount: 0,
  };
}
