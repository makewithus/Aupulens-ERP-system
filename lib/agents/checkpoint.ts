import AiWorkflowPolicy from "@/models/ai/AiWorkflowPolicy";
import { getDocType } from "@/lib/kernel";

/**
 * PLT-14 (Cross-module 03 pp. 16-20, D42): when an agent's action must stop for a person.
 * `needsCheckpoint` is pure; the trust counters (first-time tracking) live on the action's
 * `ai_policies` row (AiWorkflowPolicy, workflowId `<agentId>:<docType>:<action>`).
 */

export const DEFAULT_FIRST_TIME_APPROVALS = 3;
export const DEFAULT_HARD_VALUE_CAP_MINOR = 50_000_000; // ₹5 lakh
export const UNDO_WINDOW_MS = 7 * 24 * 3600_000;

export const actionPolicyId = (agentId: string, docType: string, action: string) => `${agentId}:${docType}:${action}`;

/** p. 17 floors that hold whatever the amount: `<docType>:<action>` patterns. */
const SENSITIVE: Array<[RegExp, string]> = [
  [/^finance\.payment_run:/, "money leaving the company (payment run)"],
  [/^hr\.payroll_run:disburse$/, "money leaving the company (payroll disbursement)"],
  [/(^|[._:])(refund|advance)s?([._:]|$)/, "money leaving the company (refund or advance)"],
  [/^tax\.|(^|[._])(gst|tds|pf|esi)[._]|:file(_return)?$|eway_bill_bulk/, "statutory filing or return"],
  [/^finance\.(period|fiscal_year):|:(void|delete)$/, "closed period, reopening, voiding or deleting"],
  [/^(masters\.)?party:(merge|update_bank|update_tax)$/, "party bank details, tax identity or merge"],
  [/^(platform\.role|platform\.user|admin\.|ai\.policy|finance\.posting_rule)/, "user roles, permissions, AI policies or posting rules"],
];
/** Sensitive only above the tenant's tolerance (price list, credit limit, write-off). */
const TOLERANCE = /price|credit_limit|write_?off/;

/** Floor that holds for the action itself (what PUT /api/v2/ai/policies refuses to lower). */
export function structuralSensitive(docType: string, action: string): string | null {
  const key = `${docType}:${action}`;
  for (const [re, why] of SENSITIVE) if (re.test(key)) return why;
  try {
    if (getDocType(docType).transitions[action]?.checkpoint === "always") return "action definition carries checkpoint: always";
  } catch {
    // not a kernel docType: patterns only
  }
  return null;
}

export interface CheckpointPolicy {
  checkpoint?: "always" | "first_time" | "never";
  firstTimeApprovals?: number;
  valueCapMinor?: number;
  minConfidence?: number;
  trust?: Record<string, number>;
  maxAppliedMinor?: number;
  lastApproved?: { model?: string; promptVersion?: string; policyVersion?: number };
  policyVersion?: number;
  /** From the tenant row. */
  hardValueCapMinor?: number;
  toleranceMinor?: number;
  /** From the agent row and the registry/tenant autonomy. */
  paused?: boolean;
  autonomous: boolean;
}

export interface CheckpointProposal {
  kind: string;
  docType: string;
  action: string;
  params?: Record<string, unknown>;
  fromState?: string | null;
  amountMinor?: number;
  confidence?: number;
  trustKeys: string[];
  run?: { model?: string; promptVersion?: string };
  hasUndo: boolean;
  hasOwner: boolean;
}

/** Sensitive at run time: the structural floor plus the amount- and params-dependent ones. */
export function sensitiveReason(p: CheckpointProposal, policy: Pick<CheckpointPolicy, "hardValueCapMinor" | "toleranceMinor" | "checkpoint">): string | null {
  const s = structuralSensitive(p.docType, p.action);
  if (s) return s;
  if (policy.checkpoint === "always") return "policy checkpoint: always";
  if (p.action === "cancel" && /^(posted|closed|paid)$/i.test(String(p.fromState ?? ""))) return "voiding a posted document";
  const params = p.params ?? {};
  if (p.kind === "update_master" && params.master === "party" && (params.op === "merge" || Object.keys((params.fields as object) ?? {}).some((k) => /bank|gstin|pan|tax/i.test(k)))) {
    return "party bank details, tax identity or merge";
  }
  if (TOLERANCE.test(`${p.docType}:${p.action}`) && (p.amountMinor === undefined || p.amountMinor > (policy.toleranceMinor ?? 0))) return "price, credit limit or write-off above tolerance";
  if (p.amountMinor !== undefined && p.amountMinor > (policy.hardValueCapMinor ?? DEFAULT_HARD_VALUE_CAP_MINOR)) return "single action above the hard value cap";
  if (!p.hasUndo) return "no undo";
  return null;
}

/** kernel.needsCheckpoint (p. 18): sensitive, any first-time condition, above valueCap or below minConfidence. */
export function needsCheckpoint(policy: CheckpointPolicy, p: CheckpointProposal): { checkpoint: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const sensitive = sensitiveReason(p, policy);
  if (sensitive) reasons.push(`sensitive: ${sensitive}`);
  if (!policy.autonomous) reasons.push("agent is not enabled for autonomous runs");
  if (policy.paused) reasons.push("agent paused by circuit breaker");
  if (!p.hasOwner) reasons.push("no accountable owner on the policy");
  if (policy.checkpoint !== "never") {
    const n = policy.firstTimeApprovals ?? DEFAULT_FIRST_TIME_APPROVALS;
    for (const k of p.trustKeys) if ((policy.trust?.[trustField(k)] ?? 0) < n) reasons.push(`first-time: ${k}`);
    if (p.amountMinor !== undefined && (policy.maxAppliedMinor === undefined || p.amountMinor > policy.maxAppliedMinor)) reasons.push("first-time: amount above the highest applied");
    const last = policy.lastApproved;
    if (last && ((p.run?.model ?? "") !== (last.model ?? "") || (p.run?.promptVersion ?? "") !== (last.promptVersion ?? "") || (policy.policyVersion ?? 1) !== (last.policyVersion ?? 1))) {
      reasons.push("first-time: model, prompt or policy changed since the last approved run");
    }
  }
  if (policy.valueCapMinor !== undefined && p.amountMinor !== undefined && p.amountMinor > policy.valueCapMinor) reasons.push("amount above valueCap");
  if (policy.minConfidence !== undefined && (p.confidence ?? 0) < policy.minConfidence) reasons.push("confidence below minConfidence");
  return { checkpoint: reasons.length > 0, reasons };
}

export interface FirstTimeFacts {
  counterpartyId?: string;
  itemIds?: string[];
  accountIds?: string[];
  taxCodes?: string[];
  templateId?: string;
}

/** The first-time dimensions of one run (p. 17); `kind` is the action kind itself. */
export function trustKeys(f: FirstTimeFacts = {}): string[] {
  return [
    "kind",
    ...(f.counterpartyId ? [`party:${f.counterpartyId}`] : []),
    ...(f.itemIds ?? []).map((i) => `item:${i}`),
    ...(f.accountIds ?? []).map((a) => `account:${a}`),
    ...(f.taxCodes ?? []).map((t) => `tax:${t}`),
    ...(f.templateId ? [`template:${f.templateId}`] : []),
  ];
}
// Mongo field names cannot hold "." or start with "$".
const trustField = (k: string) => k.replace(/[.$]/g, "_");

/** What a run changes, as compared between the preview and the real transaction. */
export interface Effects {
  docType: string;
  action: string;
  fromState: string | null;
  toState: string;
  changedFields: string[];
}
export function effectsOf(docType: string, audit: { action: string; fromState?: string | null; toState: string; changedFields?: string[] }): Effects {
  // createdBy depends on who runs it (set for user actors only), not on what the action does.
  const fields = (audit.changedFields ?? []).filter((f) => f !== "createdBy");
  return { docType, action: audit.action, fromState: audit.fromState ?? null, toState: audit.toState, changedFields: fields.sort() };
}
/** `stateOnly` after a person's edits: fields may differ, the transition may not. */
export function sameEffects(preview: Effects, real: Effects, stateOnly = false): boolean {
  const base = preview.docType === real.docType && preview.action === real.action && preview.fromState === real.fromState && preview.toState === real.toState;
  return base && (stateOnly || [...preview.changedFields].sort().join(",") === real.changedFields.join(","));
}

/** First-time tracking: a clean approval counts toward n for each key; an edit, rejection or undo resets them. */
export async function recordOutcome(input: {
  tenantId: string; agentId: string; docType: string; action: string; trustKeys: string[];
  outcome: "approved" | "edited" | "rejected" | "undone";
  amountMinor?: number; run?: { model?: string; promptVersion?: string }; policyVersion?: number;
}) {
  const fields = input.trustKeys.map((k) => `trust.${trustField(k)}`);
  const update: Record<string, unknown> =
    input.outcome === "approved"
      ? {
          $inc: Object.fromEntries(fields.map((f) => [f, 1])),
          $set: { lastApproved: { model: input.run?.model, promptVersion: input.run?.promptVersion, policyVersion: input.policyVersion ?? 1 } },
          ...(input.amountMinor !== undefined ? { $max: { maxAppliedMinor: input.amountMinor } } : {}),
        }
      : { $set: Object.fromEntries(fields.map((f) => [f, 0])) };
  await AiWorkflowPolicy.updateOne(
    { tenantId: input.tenantId, workflowId: actionPolicyId(input.agentId, input.docType, input.action) },
    { ...update, $setOnInsert: { agentId: input.agentId, docType: input.docType, action: input.action } },
    { upsert: true },
  );
}
