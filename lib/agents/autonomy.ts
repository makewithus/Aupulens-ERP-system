import mongoose, { type ClientSession } from "mongoose";
import { hasPermission } from "@/lib/platform/access/permissions";
import AiWorkflowPolicy, { type IAiWorkflowPolicy } from "@/models/ai/AiWorkflowPolicy";
import AiActionProposal from "@/models/ai/AiActionProposal";
import AgentRun from "@/models/ai/AgentRun";
import DocumentAudit from "@/models/shared/DocumentAudit";
import User from "@/models/auth/User";
import { runFinancialTransaction, supportsTransactions } from "@/lib/accounting/financialTransaction";
import { createDocument, transition } from "@/lib/kernel";
import { appendAudit } from "@/lib/audit/chain";
import { reverseJournal } from "@/lib/accounting/posting";
import type { KernelActor } from "@/lib/kernel/types";
import { disabledAgentScope } from "@/lib/aiRuntime/runtime/killSwitch";
import { AI_AUTONOMY_LEVEL_ORDER } from "@/lib/constants/statuses";
import { AgentError, agentAutonomy, propose, raiseAttention, validateParams, type Subject } from "./proposals";
import { getAgent } from "./registry";
import { postingKillReason } from "./proactive/killSwitches";
import {
  UNDO_WINDOW_MS,
  structuralSensitive,
  actionPolicyId,
  effectsOf,
  needsCheckpoint,
  recordOutcome,
  sameEffects,
  trustKeys,
  type Effects,
  type FirstTimeFacts,
} from "./checkpoint";

/**
 * PLT-14 (Cross-module 03 pp. 16-20, D42): kernel.applyAsAgent. An agent's create/transition
 * either stops at a checkpoint (a PLT-10 proposal a named person applies) or runs autonomously
 * through the same kernel call a person would make, as the accountable owner, in one transaction
 * that aborts when the real effects differ from the dry-run preview. Undo, circuit breaker and
 * kill switch live here too.
 */

export const UNDO_RATE_LIMIT = 0.02;
export const ERROR_SPIKE = 5;
export const DEFAULT_DAILY_ACTION_BUDGET = 500;

const istDay = (d = new Date()) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
const dayStart = (day: string) => new Date(`${day}T00:00:00+05:30`);

export interface ApplyAsAgentInput {
  tenantId: string;
  agentId: string;
  kind: "create_doc" | "transition";
  /** create_doc {docType, data}; transition {docType, docId, action, payload?}. */
  params: Record<string, unknown>;
  subject: Subject;
  summary: string;
  reason?: string;
  evidence?: Array<{ label: string; ref?: string }>;
  amountMinor?: number;
  confidence?: number;
  firstTime?: FirstTimeFacts;
  /** The action that reverses this one; without it the action is treated as sensitive. */
  undo?: { action: string; args?: Record<string, unknown> };
  /** Provenance; provider/model are read from the agent_runs row when `agentRunId` is given. */
  run?: { agentRunId?: string; provider?: string; model?: string; promptVersion?: string };
  /** What the rule-miner groups on: same key = same decision (p. 16). */
  decision?: { key: string; trigger: string; when?: unknown };
  idempotencyKey: string;
  /** The preview the agent prepared; omitted, it is simulated now. */
  preview?: Effects;
}

export type ApplyResult =
  | { mode: "checkpoint"; reasons: string[]; proposalId: string; preview?: Effects }
  | { mode: "autonomous"; auditId: string; doc: Record<string, any>; preview: Effects };

type Tx = { session: ClientSession | null; afterCommit: Array<() => Promise<void> | void> };

function runKernel(tenantId: string, kind: ApplyAsAgentInput["kind"], params: Record<string, any>, actor: KernelActor, key: string, tx: Tx, auditExtra?: Record<string, unknown>, reason?: string) {
  if (kind === "create_doc") {
    return createDocument({ tenantId, docType: params.docType, data: params.data, actor, idempotencyKey: key, session: tx.session, afterCommit: tx.afterCommit, auditExtra });
  }
  return transition({ tenantId, docType: params.docType, docId: params.docId, action: params.action, payload: params.payload, actor, idempotencyKey: key, reason, session: tx.session, afterCommit: tx.afterCommit, auditExtra });
}

class DryRunAbort extends Error {
  constructor(readonly effects: Effects) {
    super("dry run");
  }
}

/** simulate_transition: run the kernel call in a transaction and always abort it. */
async function simulate(tenantId: string, kind: ApplyAsAgentInput["kind"], params: Record<string, any>, agentId: string, key: string): Promise<Effects | undefined> {
  if (!supportsTransactions()) return undefined; // without a transaction a dry run would write
  try {
    await runFinancialTransaction(async (tx) => {
      // System actor: the preview is about what changes, not who may do it (the real run checks the owner).
      const out = await runKernel(tenantId, kind, params, { kind: "system", id: `agent:${agentId}` }, `dryrun:${key}`, { session: tx!.session, afterCommit: [] });
      throw new DryRunAbort(effectsOf(params.docType, out.audit as any));
    });
  } catch (err) {
    if (err instanceof DryRunAbort) return err.effects;
    throw err;
  }
  return undefined;
}

async function resolveRun(tenantId: string, run: ApplyAsAgentInput["run"]) {
  if (!run?.agentRunId || !mongoose.isValidObjectId(run.agentRunId)) return run ?? {};
  const row = await AgentRun.findOne({ _id: run.agentRunId, tenantId }).select("provider model").lean<{ provider?: string; model?: string } | null>();
  if (!row) throw new AgentError("AGENT_RUN_UNKNOWN", 422, "agentRunId is not an agent_runs row of this workspace.");
  return { ...run, provider: row.provider, model: row.model };
}

/** Stage 6 Finance default routine approval cap: ₹50,000 in paise (D46) and daily action budget. */
export const DEFAULT_STAGE6_ROUTINE_CAP_MINOR = 5_000_000;
export const DEFAULT_STAGE6_DAILY_ACTION_BUDGET = 500;

export async function loadPolicies(tenantId: string, agentIdOrAlias: string, docType: string, action: string) {
  const agent = getAgent(agentIdOrAlias);
  const agentId = agent?.id ?? agentIdOrAlias;
  const linked = agent?.workflows ?? [];
  const scopeIds = Array.from(new Set(["tenant", agentId, actionPolicyId(agentId, docType, action), ...linked]));
  const rows = await AiWorkflowPolicy.find({ tenantId, workflowId: { $in: scopeIds } }).lean<IAiWorkflowPolicy[]>();
  const by = (id: string) => rows.find((r) => r.workflowId === id);
  const linkedRows = rows.filter((r) => linked.includes(r.workflowId));
  return { tenantRow: by("tenant"), agentRow: by(agentId), actionRow: by(actionPolicyId(agentId, docType, action)), linkedRows };
}

/**
 * Seeds baseline Stage 6 Finance policy defaults (₹50,000 cap, 500 actions/day, killSwitchEnabled: false)
 * using `$setOnInsert` so existing tenant customizations or opt-in D42h settings are never overwritten.
 */
export async function seedStage6DefaultPolicies(tenantId: string): Promise<{ seeded: number }> {
  const financeAgents = ["ap-clerk", "bank-matcher", "ar-collector", "close-manager", "books-health", "task-agent", "cash-agent", "tax-agent", "expense-agent", "revenue-agent", "fixed-assets-agent", "flux-agent"];
  let seeded = 0;
  for (const agentId of financeAgents) {
    const def = getAgent(agentId);
    const res = await AiWorkflowPolicy.updateOne(
      { tenantId, workflowId: agentId },
      {
        $setOnInsert: {
          tenantId,
          workflowId: agentId,
          enabled: true,
          killSwitchEnabled: false,
          maxAutonomyLevel: def?.defaultAutonomy === "never_autonomous" ? "never_autonomous" : def?.defaultAutonomy ?? "recommend",
          dailyActionBudget: DEFAULT_STAGE6_DAILY_ACTION_BUDGET,
          valueCapMinor: DEFAULT_STAGE6_ROUTINE_CAP_MINOR,
          minConfidence: 0.9,
          policyVersion: 1,
        },
      },
      { upsert: true },
    );
    if (res.upsertedCount > 0) seeded += 1;
  }
  return { seeded };
}

export async function applyAsAgent(input: ApplyAsAgentInput): Promise<ApplyResult> {
  const agent = getAgent(input.agentId);
  if (!agent) throw new AgentError("AGENT_UNKNOWN", 404, `Unknown agent ${input.agentId}.`);
  const agentId = agent.id;
  const { tenantId, kind } = input;
  if (!agent.kinds.includes(kind)) throw new AgentError("KIND_NOT_ALLOWED", 422, `${agentId} may not ${kind}.`);
  validateParams(kind, input.params);
  if (!input.idempotencyKey?.trim()) throw new AgentError("IDEMPOTENCY_KEY_REQUIRED", 400, "idempotencyKey is required.");
  const off = await disabledAgentScope(tenantId, agentId, agent.module, agent.workflows);
  if (off) throw new AgentError("AGENT_DISABLED", 423, `Agent runs are switched off (${off}).`);

  const params = input.params as Record<string, any>;
  const docType = String(params.docType);
  const action = kind === "create_doc" ? "create" : String(params.action);
  const key = `agent:${agentId}:${input.idempotencyKey}`;
  const { tenantRow, agentRow, actionRow, linkedRows } = await loadPolicies(tenantId, agentId, docType, action);
  const disabledLinked = linkedRows.find((w) => w.enabled === false);
  if (disabledLinked) throw new AgentError("AGENT_DISABLED", 423, `Linked workflow is switched off (${disabledLinked.workflowId}).`);
  const paused = Boolean(agentRow?.paused) || linkedRows.some((w) => Boolean(w.paused)) || (await checkTokenBudget(tenantId, agentId, agentRow));
  const autonomy = await agentAutonomy(tenantId, agentId);
  const run = await resolveRun(tenantId, input.run);
  const preview = input.preview ?? (await simulate(tenantId, kind, params, agentId, key));

  // Merge valueCapMinor & minConfidence under strictest-wins across action policy, agent policy, and linked AI-xx rows (D46/D50).
  const candidateCaps = [actionRow?.valueCapMinor, agentRow?.valueCapMinor, ...linkedRows.map((w) => w.valueCapMinor)].filter(
    (v): v is number => typeof v === "number" && Number.isFinite(v),
  );
  const effectiveCapMinor =
    candidateCaps.length > 0
      ? Math.min(...candidateCaps)
      : agent.module === "finance"
        ? DEFAULT_STAGE6_ROUTINE_CAP_MINOR
        : undefined;
  const candidateConfidences = [actionRow?.minConfidence, agentRow?.minConfidence, ...linkedRows.map((w) => w.minConfidence)].filter(
    (v): v is number => typeof v === "number" && Number.isFinite(v),
  );
  const effectiveMinConfidence = candidateConfidences.length > 0 ? Math.max(...candidateConfidences) : undefined;
  const effectiveCheckpoint =
    agent.defaultAutonomy === "never_autonomous" || linkedRows.some((w) => w.checkpoint === "always")
      ? "always"
      : actionRow?.checkpoint;

  const ownerId = actionRow?.accountableOwnerId;
  const owner = ownerId && mongoose.isValidObjectId(ownerId)
    ? await User.findOne({ _id: ownerId, tenantId }).select("role name").lean<{ _id: unknown; role?: string; name?: string } | null>()
    : null;
  const keys = trustKeys(input.firstTime);
  const verdict = needsCheckpoint(
    {
      checkpoint: effectiveCheckpoint, firstTimeApprovals: actionRow?.firstTimeApprovals, valueCapMinor: effectiveCapMinor,
      minConfidence: effectiveMinConfidence, trust: actionRow?.trust, maxAppliedMinor: actionRow?.maxAppliedMinor,
      lastApproved: actionRow?.lastApproved, policyVersion: actionRow?.policyVersion,
      hardValueCapMinor: tenantRow?.hardValueCapMinor, toleranceMinor: tenantRow?.toleranceMinor,
      paused: Boolean(paused),
      autonomous: AI_AUTONOMY_LEVEL_ORDER.indexOf(autonomy) >= AI_AUTONOMY_LEVEL_ORDER.indexOf("execute"),
    },
    { kind, docType, action, params, fromState: preview?.fromState, amountMinor: input.amountMinor, confidence: input.confidence, trustKeys: keys, run, hasUndo: Boolean(input.undo?.action), hasOwner: Boolean(owner) },
  );
  if (!preview) verdict.reasons.push("no dry run possible (database without transactions)");
  // An agent's own write may post (postEvent): platform/tenant/posting_agents/agent/action-class switches send it to a person.
  const postKill = await postingKillReason(tenantId, agentId, `${docType}:${action}`);
  if (postKill) verdict.reasons.push(postKill);

  const agentAudit = {
    agentId, accountableOwnerId: owner ? String(owner._id) : "", agentRunId: run.agentRunId, provider: run.provider, model: run.model,
    promptVersion: run.promptVersion, amountMinor: input.amountMinor, trustKeys: keys, undo: input.undo, decision: input.decision, preview,
  };

  if (verdict.reasons.length > 0) {
    const { proposal } = await propose({
      tenantId, agentId, kind, params, subject: input.subject, confidence: input.confidence, amountMinor: input.amountMinor, severity: "warn",
      preview: {
        summary: input.summary, reason: input.reason, evidence: input.evidence, effects: preview,
        autonomy: { reasons: verdict.reasons, docType, action, policyVersion: actionRow?.policyVersion ?? 1, agentAudit },
      },
    });
    return { mode: "checkpoint", reasons: verdict.reasons, proposalId: String(proposal._id), preview };
  }

  const actor: KernelActor = { kind: "agent", id: String(owner!._id), role: owner!.role, name: agent.label };
  try {
    const out = await runFinancialTransaction(async (tx) => {
      const res = await runKernel(tenantId, kind, params, actor, key, { session: tx?.session ?? null, afterCommit: tx?.afterCommit ?? [] }, { agent: { ...agentAudit, autonomous: true } }, `Autonomous: ${input.summary}`);
      if (!sameEffects(preview!, effectsOf(docType, res.audit as any))) {
        throw new AgentError("PREVIEW_MISMATCH", 409, "The real effects differ from the preview; nothing was written.");
      }
      return res;
    });
    if (!(out as { deduped?: boolean }).deduped) {
      if (input.amountMinor !== undefined) {
        await AiWorkflowPolicy.updateOne(
          { tenantId, workflowId: actionPolicyId(agentId, docType, action) },
          { $max: { maxAppliedMinor: input.amountMinor } },
        );
      }
      await bumpAgentStat(tenantId, agentId, "actions");
    }
    return { mode: "autonomous", auditId: String((out.audit as any)._id), doc: out.doc as Record<string, any>, preview: preview! };
  } catch (err) {
    await bumpAgentStat(tenantId, agentId, "errors");
    throw err;
  }
}

// ── Circuit breaker (p. 18, guardrail 4) ───────────────────────────────────────

async function checkTokenBudget(tenantId: string, agentId: string, agentRow?: IAiWorkflowPolicy): Promise<boolean> {
  if (!agentRow?.dailyTokenBudget) return false;
  const [sum] = await AgentRun.aggregate<{ t: number }>([
    { $match: { tenantId, agentId, createdAt: { $gte: dayStart(istDay()) } } },
    { $group: { _id: null, t: { $sum: { $add: ["$usage.input", "$usage.output"] } } } },
  ]);
  if ((sum?.t ?? 0) < agentRow.dailyTokenBudget) return false;
  await pauseAgent(tenantId, agentId, "daily spend budget exceeded");
  return true;
}

async function bumpAgentStat(tenantId: string, agentId: string, field: "actions" | "undos" | "errors") {
  const day = istDay();
  let row = await AiWorkflowPolicy.findOneAndUpdate({ tenantId, workflowId: agentId, "stats.day": day }, { $inc: { [`stats.${field}`]: 1 } }, { new: true }).lean<IAiWorkflowPolicy | null>();
  // shortcut: two first-of-day bumps racing can drop one count; fine for a daily rate, use $inc pipelines if it matters.
  row ??= await AiWorkflowPolicy.findOneAndUpdate(
    { tenantId, workflowId: agentId },
    { $set: { stats: { day, actions: 0, undos: 0, errors: 0, [field]: 1 } } },
    { new: true, upsert: true, setDefaultsOnInsert: true },
  ).lean<IAiWorkflowPolicy | null>();
  const s = row!.stats!;
  const why =
    s.actions > 0 && s.undos / s.actions > UNDO_RATE_LIMIT ? `undo rate ${((100 * s.undos) / s.actions).toFixed(1)}% today (limit 2%)`
    : s.errors >= ERROR_SPIKE ? `${s.errors} failed autonomous actions today`
    : s.actions >= (row!.dailyActionBudget ?? DEFAULT_DAILY_ACTION_BUDGET) ? "daily action budget exceeded"
    : null;
  if (why) await pauseAgent(tenantId, agentId, why);
}

/** A paused agent goes back to checkpoint mode until an admin resumes it (PUT /api/v2/ai/policies/<agentId> {paused: false}). */
export async function pauseAgent(tenantId: string, agentId: string, reason: string) {
  const res = await AiWorkflowPolicy.updateOne(
    { tenantId, workflowId: agentId, paused: { $ne: true } },
    { $set: { paused: true, pausedReason: reason, pausedAt: new Date() } },
  );
  if (res.modifiedCount === 0) return;
  const agent = getAgent(agentId)!;
  await raiseAttention({
    tenantId, agentId, kind: "exception", dedupeKey: `breaker:${istDay()}`, severity: "critical", assignee: { role: "admin" },
    title: `${agent.label} paused: ${reason}`, why: "Circuit breaker: the agent runs in checkpoint mode until an admin resumes it.",
    subject: { type: "agent", id: agentId, label: agent.label },
  });
}

// ── Undo (p. 18, guardrail 3) ──────────────────────────────────────────────────

export async function undoAction(input: { tenantId: string; auditId: string; actor: KernelActor; reasonCode: string; note?: string }) {
  if (!input.reasonCode?.trim()) throw new AgentError("BAD_REQUEST", 400, "reasonCode is required.");
  if (!mongoose.isValidObjectId(input.auditId)) throw new AgentError("NOT_FOUND", 404, "Action not found.");
  const audit = await DocumentAudit.findOne({ _id: input.auditId, tenantId: input.tenantId, "agent.autonomous": true }).lean<Record<string, any> | null>();
  if (!audit) throw new AgentError("NOT_FOUND", 404, "Autonomous action not found.");
  const agentInfo = audit.agent as { agentId: string; undo?: { action: string; args?: Record<string, unknown> }; trustKeys?: string[] };
  if (!agentInfo.undo?.action) throw new AgentError("NO_UNDO", 409, "This action has no undo.");
  if (Date.now() - new Date(audit.createdAt).getTime() > UNDO_WINDOW_MS) throw new AgentError("UNDO_WINDOW_CLOSED", 409, "The 7-day undo window has closed.");
  if (await DocumentAudit.exists({ tenantId: input.tenantId, undoOf: audit._id })) throw new AgentError("ALREADY_UNDONE", 409, "This action was already undone.");

  // The kernel applies the person's RBAC, SoD and the period lock (an undo stops once the period locks).
  if (audit.docType === "finance.journal" || audit.docType === "JournalEntry" || agentInfo.undo.action === "reverse_journal") {
    const out = await runFinancialTransaction(async (tx) => {
      const reversed = await reverseJournal(
        input.tenantId,
        String(audit.docId),
        {
          date: new Date(),
          ref: `Undo (${input.reasonCode})${input.note ? `: ${input.note}` : ""}`,
          createdBy: mongoose.isValidObjectId(input.actor.id) ? input.actor.id : undefined,
        },
        tx ? { session: tx.session ?? null, afterCommit: tx.afterCommit ?? [] } : null,
      );
      const undoAudit = await appendAudit({
        tenantId: input.tenantId,
        objectType: audit.docType,
        objectId: audit.docId,
        docNumber: audit.docNumber,
        action: "reverse_journal",
        fromState: "posted",
        toState: "reversed",
        actor: { kind: input.actor.kind, id: input.actor.id, ...(input.actor.name ? { name: input.actor.name } : {}) },
        undoOf: audit._id,
        reasonCode: input.reasonCode,
        session: tx?.session ?? null,
      });
      return { audit: undoAudit, doc: reversed, deduped: false };
    });
    await recordOutcome({ tenantId: input.tenantId, agentId: agentInfo.agentId, docType: audit.docType, action: audit.action, trustKeys: agentInfo.trustKeys ?? ["kind"], outcome: "undone" });
    await bumpAgentStat(input.tenantId, agentInfo.agentId, "undos");
    return out;
  }

  if (audit.docType === "finance.bank_match" && agentInfo.undo.action === "unmatch") {
    const existingUndo = await DocumentAudit.findOne({ tenantId: input.tenantId, undoOf: audit._id }).lean<Record<string, any> | null>();
    if (existingUndo) return { audit: existingUndo, doc: null, deduped: true };
    const { unmatchBankLine } = await import("@/lib/accounting/bankReconcile");
    const args = (agentInfo.undo.args ?? {}) as { statementId?: string; lineId?: string; targets?: Array<{ journalEntryId: string; journalLineId: string }> };
    const unmatchRes = await unmatchBankLine({
      tenantId: input.tenantId,
      statementId: String(args.statementId ?? audit.docId),
      lineId: String(args.lineId ?? ""),
      targets: Array.isArray(args.targets) ? args.targets : [],
    });
    const undoAudit = await appendAudit({
      tenantId: input.tenantId,
      objectType: "finance.bank_match",
      objectId: audit.docId,
      docNumber: audit.docNumber,
      action: "unmatch",
      fromState: "reconciled",
      toState: "unreconciled",
      actor: { kind: input.actor.kind, id: input.actor.id, ...(input.actor.name ? { name: input.actor.name } : {}) },
      undoOf: audit._id,
      reasonCode: input.reasonCode,
      after: { lineId: args.lineId, targets: args.targets, note: input.note },
    });
    await recordOutcome({
      tenantId: input.tenantId,
      agentId: agentInfo.agentId,
      docType: audit.docType,
      action: audit.action,
      trustKeys: agentInfo.trustKeys ?? ["kind"],
      outcome: "undone",
    });
    await bumpAgentStat(input.tenantId, agentInfo.agentId, "undos");
    return { audit: undoAudit, doc: unmatchRes, deduped: false };
  }

  const res = await transition({
    tenantId: input.tenantId, docType: audit.docType, docId: String(audit.docId), action: agentInfo.undo.action, payload: agentInfo.undo.args,
    actor: input.actor, idempotencyKey: `undo:${audit._id}`, reason: `Undo (${input.reasonCode})${input.note ? `: ${input.note}` : ""}`,
    auditExtra: { undoOf: audit._id, reasonCode: input.reasonCode },
  });
  if (!res.deduped) {
    // The undo row (reasonCode) is what the agent's eval set reads as a negative example.
    await recordOutcome({ tenantId: input.tenantId, agentId: agentInfo.agentId, docType: audit.docType, action: audit.action, trustKeys: agentInfo.trustKeys ?? ["kind"], outcome: "undone" });
    await bumpAgentStat(input.tenantId, agentInfo.agentId, "undos");
  }
  return { audit: res.audit, doc: res.doc, deduped: res.deduped };
}

/** GET /api/v2/agents/{id}/activity: what an agent did (digest and timeline). Defaults to yesterday (IST). */
export async function agentActivity(tenantId: string, agentIdOrAlias: string, from?: Date, to?: Date) {
  const agent = getAgent(agentIdOrAlias);
  if (!agent) throw new AgentError("AGENT_UNKNOWN", 404, `Unknown agent ${agentIdOrAlias}.`);
  const agentId = agent.id;
  const yesterday = istDay(new Date(Date.now() - 86_400_000));
  const start = from ?? dayStart(yesterday);
  const end = to ?? (from ? new Date() : new Date(dayStart(yesterday).getTime() + 86_400_000));
  const rows = await DocumentAudit.find({ tenantId, "agent.agentId": agentId, createdAt: { $gte: start, $lt: end } })
    .sort({ createdAt: -1 }).limit(1000).lean<Array<Record<string, any>>>();
  const undone = new Set(
    (await DocumentAudit.find({ tenantId, undoOf: { $in: rows.map((r) => r._id) } }).select("undoOf").lean<Array<{ undoOf: unknown }>>()).map((u) => String(u.undoOf)),
  );
  const actions = rows.map((r) => ({
    auditId: String(r._id), docType: r.docType, docId: String(r.docId), docNumber: r.docNumber, action: r.action, toState: r.toState,
    autonomous: Boolean(r.agent?.autonomous), amountMinor: r.agent?.amountMinor, approvedBy: r.agent?.autonomous ? undefined : r.actor,
    accountableOwnerId: r.agent?.accountableOwnerId, undone: undone.has(String(r._id)),
    canUndo: Boolean(r.agent?.autonomous && r.agent?.undo && !undone.has(String(r._id)) && Date.now() - new Date(r.createdAt).getTime() <= UNDO_WINDOW_MS),
    createdAt: r.createdAt,
  }));
  const byDocType: Record<string, { count: number; autonomous: number; amountMinor: number; undone: number }> = {};
  for (const a of actions) {
    const g = (byDocType[a.docType] ??= { count: 0, autonomous: 0, amountMinor: 0, undone: 0 });
    g.count += 1;
    g.autonomous += a.autonomous ? 1 : 0;
    g.amountMinor += a.amountMinor ?? 0;
    g.undone += a.undone ? 1 : 0;
  }
  const policy = await AiWorkflowPolicy.findOne({ tenantId, workflowId: agentId }).select("paused pausedReason").lean<{ paused?: boolean; pausedReason?: string } | null>();
  return { agentId, module: agent.module, from: start, to: end, summary: { byDocType, paused: Boolean(policy?.paused), pausedReason: policy?.pausedReason }, actions };
}

// ── PUT /api/v2/ai/policies/{id} (admin only; audited; floors enforced here) ───

const MODULE_IDS = new Set(["finance", "sales", "inventory", "procurement", "manufacturing", "hr", "crm", "projects", "logistics", "platform"]);
const FIELDS = {
  tenant: ["enabled", "hardValueCapMinor", "toleranceMinor"],
  module: ["enabled"],
  agent: ["enabled", "paused", "dailyActionBudget", "dailyTokenBudget", "maxAutonomyLevel", "killSwitchEnabled"],
  action: ["mode", "checkpoint", "firstTimeApprovals", "valueCapMinor", "minConfidence", "accountableOwnerId"],
} as const;

export const L4_GRADUATION_MIN_DECISIONS = 50;
export const L4_GRADUATION_MAX_OVERRIDE_RATE = 0.02;

export interface L4GraduationCheck {
  passed: boolean;
  missingGates: string[];
  decisionCount: number;
  overrideRate: number;
  evalPassed: boolean;
}

/**
 * AC-UPG-003 (PRD §60.3): Promotion from L3 (`execute`) to L4 (`controlled_autonomous` / `agent_auto`)
 * requires passing offline/mocked eval suite + measured clean approval sample (`>= 50` decisions,
 * `<= 2%` override/undo rate) + accountable owner on action policies.
 */
export async function checkL4GraduationEvidence(
  tenantId: string,
  agentId: string,
  options: { requireAccountableOwner?: boolean; accountableOwnerId?: unknown } = {},
): Promise<L4GraduationCheck> {
  const missingGates: string[] = [];
  const def = getAgent(agentId);

  let evalPassed = true;
  if (def?.evalSet) {
    const { ALL_AGENT_EVAL_SETS, runMockedFinanceEvalSuites } = await import("./evalSets");
    if (ALL_AGENT_EVAL_SETS.has(def.evalSet)) {
      const report = runMockedFinanceEvalSuites([def.evalSet]);
      if (!report[def.evalSet]?.passed) {
        evalPassed = false;
        missingGates.push(`eval_suite:${def.evalSet}`);
      }
    }
  }

  if (options.requireAccountableOwner && !options.accountableOwnerId) {
    missingGates.push("accountable_owner");
  }

  const [decidedProposals, editedOrRejected, totalAudits, undoAudits] = await Promise.all([
    AiActionProposal.countDocuments({
      tenantId,
      agentId,
      status: { $in: ["executed", "rejected"] },
    }),
    AiActionProposal.countDocuments({
      tenantId,
      agentId,
      $or: [{ status: "rejected" }, { editCount: { $gt: 0 } }],
    }),
    DocumentAudit.countDocuments({
      tenantId,
      "agent.agentId": agentId,
      "agent.autonomous": true,
      undoOf: { $exists: false },
    }),
    DocumentAudit.countDocuments({
      tenantId,
      "agent.agentId": agentId,
      undoOf: { $exists: true },
    }),
  ]);

  const decisionCount = decidedProposals + totalAudits;
  const overrides = editedOrRejected + undoAudits;
  const overrideRate = decisionCount > 0 ? overrides / decisionCount : 0;

  if (decisionCount < L4_GRADUATION_MIN_DECISIONS) {
    missingGates.push(`sample_decisions (${decisionCount}/${L4_GRADUATION_MIN_DECISIONS})`);
  }
  if (decisionCount > 0 && overrideRate > L4_GRADUATION_MAX_OVERRIDE_RATE) {
    missingGates.push(`override_rate (${(overrideRate * 100).toFixed(1)}% > 2%)`);
  }

  return {
    passed: missingGates.length === 0,
    missingGates,
    decisionCount,
    overrideRate,
    evalPassed,
  };
}

export async function updatePolicy(tenantId: string, id: string, body: Record<string, unknown>, actor: KernelActor) {
  if (!hasPermission(actor, "finance.ai.policy")) throw new AgentError("FORBIDDEN", 403, "Only admins change AI policies (finance.ai.policy).");
  const [rawAgentId, docType, action] = id.split(":");
  const resolvedAgent = getAgent(rawAgentId);
  const agentId = resolvedAgent?.id ?? rawAgentId;
  const normalizedId = id === "tenant" || id.startsWith("module:") ? id : docType === undefined ? agentId : `${agentId}:${docType}:${action}`;
  const scope: keyof typeof FIELDS =
    normalizedId === "tenant" ? "tenant"
    : normalizedId.startsWith("module:") && MODULE_IDS.has(normalizedId.slice(7)) ? "module"
    : resolvedAgent && docType === undefined ? "agent"
    : resolvedAgent && docType && action && id.split(":").length === 3 ? "action"
    : (() => { throw new AgentError("NOT_FOUND", 404, `Unknown policy ${id}.`); })();

  const allowed: readonly string[] = FIELDS[scope];
  const bad = Object.keys(body).filter((k) => !allowed.includes(k));
  if (bad.length) throw new AgentError("BAD_REQUEST", 400, `Not editable on a ${scope} policy: ${bad.join(", ")}.`);
  const set: Record<string, unknown> = { ...body };

  // AC-UPG-008: tax-agent & never_autonomous agents can never become autonomous via API or policy update.
  if (scope === "agent" && resolvedAgent?.defaultAutonomy === "never_autonomous") {
    const requested = typeof body.maxAutonomyLevel === "string" ? body.maxAutonomyLevel : undefined;
    const isHigher = requested && !["observe", "recommend", "never_autonomous"].includes(requested);
    if (body.killSwitchEnabled === true || isHigher) {
      throw new AgentError("NEVER_AUTONOMOUS", 422, `${resolvedAgent.id} stays human-only (AC-UPG-008).`);
    }
  }

  if (scope === "action") {
    const floor = resolvedAgent?.defaultAutonomy === "never_autonomous" ? `${resolvedAgent.id} stays human-only` : structuralSensitive(docType, action);
    // AUT-1: a sensitive action stays at checkpoint "always", whoever asks.
    if (floor && body.checkpoint !== undefined && body.checkpoint !== "always") throw new AgentError("SENSITIVE_FLOOR", 422, `Sensitive action (${floor}): checkpoint is always.`);
    if (floor) set.checkpoint = "always";
    if (body.accountableOwnerId !== undefined) {
      const ok = typeof body.accountableOwnerId === "string" && mongoose.isValidObjectId(body.accountableOwnerId) && (await User.exists({ _id: body.accountableOwnerId, tenantId }));
      if (!ok) throw new AgentError("BAD_REQUEST", 400, "accountableOwnerId must be a user of this workspace.");
    }
    Object.assign(set, { agentId, docType, action });
  }
  if (scope === "agent" && body.paused !== undefined) {
    if (body.paused !== false) throw new AgentError("BAD_REQUEST", 400, "Only the circuit breaker pauses an agent; send paused: false to resume.");
    // Resume starts a clean day so the breaker does not trip again on the same counts.
    Object.assign(set, { stats: { day: istDay(), actions: 0, undos: 0, errors: 0 } });
  }
  const before = await AiWorkflowPolicy.findOne({ tenantId, workflowId: normalizedId }).lean<IAiWorkflowPolicy | null>();

  // AC-UPG-003: Refuse promoting an agent/action class from L3 to L4 (`controlled_autonomous` / `agent_auto`)
  // without §60.3 graduation evidence, naming every missing gate.
  const promotesToL4 =
    (scope === "agent" && body.maxAutonomyLevel === "controlled_autonomous") ||
    (scope === "action" && body.mode === "agent_auto");
  if (promotesToL4) {
    const grad = await checkL4GraduationEvidence(tenantId, agentId, {
      requireAccountableOwner: scope === "action",
      accountableOwnerId: body.accountableOwnerId ?? before?.accountableOwnerId,
    });
    if (!grad.passed) {
      throw new AgentError(
        "GRADUATION_EVIDENCE_REQUIRED",
        422,
        `Cannot enable L4 autonomy for ${agentId} without §60.3 graduation evidence. Missing gate(s): ${grad.missingGates.join(", ")}.`,
        { missingGates: grad.missingGates, decisionCount: grad.decisionCount, overrideRate: grad.overrideRate },
      );
    }
  }

  let row: IAiWorkflowPolicy | null;
  try {
    row = await AiWorkflowPolicy.findOneAndUpdate(
      { tenantId, workflowId: normalizedId },
      { $set: { ...set, changedBy: actor.id, changedAt: new Date() }, $inc: { policyVersion: 1 }, ...(body.paused === false ? { $unset: { pausedReason: 1, pausedAt: 1 } } : {}) },
      { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true },
    ).lean<IAiWorkflowPolicy | null>();
  } catch (err) {
    if ((err as { name?: string }).name === "ValidationError") throw new AgentError("BAD_REQUEST", 400, (err as Error).message);
    throw err;
  }
  await DocumentAudit.create({
    tenantId, docType: "ai.policy", docId: (row as any)._id, docNumber: normalizedId, action: "policy.update",
    fromState: `v${before?.policyVersion ?? 0}`, toState: `v${row!.policyVersion}`,
    actor: { kind: actor.kind, id: actor.id, ...(actor.name ? { name: actor.name } : {}) }, changedFields: Object.keys(body),
  });
  return row;
}
