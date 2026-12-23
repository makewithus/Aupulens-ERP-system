import mongoose from "mongoose";
import { appendAudit } from "@/lib/audit/chain";
import AiActionProposal, { type IAiActionProposal } from "@/models/ai/AiActionProposal";
import AiAttentionItem, { type AttentionKind, type AttentionSeverity } from "@/models/ai/AiAttentionItem";
import AiWorkflowPolicy from "@/models/ai/AiWorkflowPolicy";
import { AI_ACTION_STATUS, AI_ATTENTION_STATUS, AI_AUTONOMY_LEVEL_ORDER, type AiAutonomyLevel } from "@/lib/constants/statuses";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { createDocument, patchDocument, transition } from "@/lib/kernel";
import type { KernelActor } from "@/lib/kernel/types";
import { mergeParties, updatePartyFields } from "@/lib/masters/partyService";
import { upsertItem } from "@/lib/masters/itemService";
import { enqueueBusinessEvent } from "@/lib/events/outbox";
import { createPostedJournalEntry, reverseJournal, type JournalPostingInput } from "@/lib/accounting/posting";
import { promoteCodingMemoryToPostingRule, recordCodingDecision } from "@/lib/agents/codingMemory";
import Invoice from "@/models/finance/Invoice";
import Vendor from "@/models/admin/Vendor";
import PartyRole from "@/models/shared/PartyRole";
import { trackMetric } from "@/lib/platform/telemetry";
import { moduleRoles } from "@/lib/ai/commandAccess";
import { getAgent, type ProposalKind } from "./registry";
import { documentFxRate, normalizeCurrency, PaymentValidationError } from "@/lib/accounting/fxRate";
import { allocateGrniToBill } from "@/lib/accounting/grniClearing";
import { disabledAgentScope } from "@/lib/aiRuntime/runtime/killSwitch";
import { effectsOf, recordOutcome, sameEffects, type Effects } from "./checkpoint";

/**
 * PLT-10 (Cross-module 03 pp. 12-15, D39a/c): agents raise proposals (AiActionProposal) and
 * attention items (AiAttentionItem, the cross-module inbox). A proposal never acts on its own:
 * a person approves it and the change runs under that person's authority through the kernel,
 * the party/item services or the outbox, so kernel RBAC, SoD and period locks still apply.
 */

export class AgentError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AgentError";
  }
}

export type Subject = { type: string; id: string; label: string };
const PROPOSAL_TTL_MS = 7 * 24 * 3600_000;

/** Agent module → the ERP module whose roles see and decide its items (moduleRoles in lib/ai/commandAccess.ts). */
const ERP_MODULE: Record<string, string> = { logistics: "inventory", platform: "admin" };
export const INBOX_MODULES = ["finance", "sales", "inventory", "procurement", "manufacturing", "hr", "crm", "projects", "logistics", "platform"];
const rolesFor = (module: string) => moduleRoles(ERP_MODULE[module] ?? module);
const SEVERITY_TO_PRIORITY: Record<AttentionSeverity, string> = { critical: "critical", warn: "medium", info: "info" };

export function canSeeModule(role: string | undefined, module: string): boolean {
  return Boolean(role) && rolesFor(module).includes(role!);
}

/** Effective autonomy for an agent: the tenant's `ai_policies` row (AiWorkflowPolicy) can only lower the registry ceiling. */
export async function agentAutonomy(tenantId: string, agentId: string): Promise<AiAutonomyLevel> {
  const agent = getAgent(agentId);
  if (!agent) throw new AgentError("AGENT_UNKNOWN", 404, `Unknown agent ${agentId}.`);
  const linked = agent.workflows ?? [];
  const { isKilled } = await import("@/lib/agents/proactive/killSwitches");
  const kill = await isKilled(tenantId, { agentId: agent.id });
  if (kill.killed) return "recommend";
  const scopeIds = Array.from(new Set(["tenant", `module:${agent.module}`, agent.id, ...linked]));
  const rows = await AiWorkflowPolicy.find({ tenantId, workflowId: { $in: scopeIds } })
    .select("workflowId maxAutonomyLevel killSwitchEnabled enabled paused")
    .lean<Array<{ workflowId: string; maxAutonomyLevel?: AiAutonomyLevel; killSwitchEnabled?: boolean; enabled?: boolean; paused?: boolean }>>();
  if (rows.some((r) => r.enabled === false || r.paused === true)) return "recommend";
  const rank = (l: AiAutonomyLevel) => Math.max(0, AI_AUTONOMY_LEVEL_ORDER.indexOf(l));
  if (agent.defaultAutonomy === "never_autonomous") return "recommend";
  const ceiling = agent.defaultAutonomy;
  const agentRow = rows.find((r) => r.workflowId === agent.id);
  // Kill switch off (the default) holds the agent at RECOMMEND, as for every AI-runtime workflow.
  let cap: AiAutonomyLevel = agentRow?.killSwitchEnabled ? (agentRow.maxAutonomyLevel ?? "recommend") : "recommend";
  // Strictest wins across any existing linked AI-xx policy rows (absent rows stay neutral).
  for (const w of rows) {
    if (w.workflowId === agent.id || w.workflowId === "tenant" || w.workflowId === `module:${agent.module}`) continue;
    if (w.killSwitchEnabled === false || w.maxAutonomyLevel === "never_autonomous") {
      cap = "recommend";
      break;
    }
    if (w.maxAutonomyLevel && rank(w.maxAutonomyLevel) < rank(cap)) {
      cap = w.maxAutonomyLevel;
    }
  }
  return rank(cap) < rank(ceiling) ? cap : ceiling;
}

// ── Params per kind (validated at the trust boundary: agents produce these) ────

function str(v: unknown, name: string): string {
  if (typeof v !== "string" || !v.trim()) throw new AgentError("BAD_PARAMS", 422, `Proposal param "${name}" is required.`);
  return v;
}
function obj(v: unknown, name: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new AgentError("BAD_PARAMS", 422, `Proposal param "${name}" must be an object.`);
  return v as Record<string, unknown>;
}

export function validateParams(kind: ProposalKind, p: Record<string, unknown>): void {
  if (kind === "create_doc") { str(p.docType, "docType"); obj(p.data, "data"); return; }
  if (kind === "transition") { str(p.docType, "docType"); str(p.docId, "docId"); str(p.action, "action"); return; }
  if (kind === "schedule") {
    str(p.docType, "docType"); str(p.docId, "docId");
    const fields = obj(p.fields, "fields");
    if (Object.keys(fields).some((k) => k === "status" || k === "state")) throw new AgentError("BAD_PARAMS", 422, "A schedule proposal cannot change status; use a transition.");
    return;
  }
  if (kind === "message_draft") {
    if (p.channel !== "email" && p.channel !== "whatsapp") throw new AgentError("BAD_PARAMS", 422, 'Proposal param "channel" must be email or whatsapp.');
    str(p.to, "to"); str(p.body, "body"); return;
  }
  // update_master
  if (p.master === "party" && p.op === "update") { str(p.partyId, "partyId"); obj(p.fields, "fields"); return; }
  if (p.master === "party" && p.op === "merge") { str(p.survivorId, "survivorId"); str(p.duplicateId, "duplicateId"); return; }
  if (p.master === "item" && p.op === "upsert") { const it = obj(p.item, "item"); str(it.code, "item.code"); str(it.name, "item.name"); return; }
  throw new AgentError("BAD_PARAMS", 422, "update_master needs master party (update | merge) or item (upsert).");
}

// ── Raise ─────────────────────────────────────────────────────────────────────

export interface ProposeInput {
  tenantId: string;
  agentId: string;
  kind: ProposalKind;
  params: Record<string, unknown>;
  subject: Subject;
  /** What the card shows: summary, reason, evidence [{label, ref}], optional posting preview lines. */
  preview: { summary: string; reason?: string; evidence?: Array<{ label: string; ref?: string }>; posting?: unknown[] } & Record<string, unknown>;
  confidence?: number;
  severity?: AttentionSeverity;
  amountMinor?: number;
  assignee?: { userId?: string; role?: string };
  dueAt?: Date;
  /** The user who asked (Aupulens chat); absent for background agents. */
  requestedBy?: string;
}

export async function propose(input: ProposeInput) {
  const agent = getAgent(input.agentId);
  if (!agent) throw new AgentError("AGENT_UNKNOWN", 404, `Unknown agent ${input.agentId}.`);
  if (!agent.kinds.includes(input.kind)) throw new AgentError("KIND_NOT_ALLOWED", 422, `${agent.id} may not propose ${input.kind}.`);
  validateParams(input.kind, input.params);
  str(input.preview?.summary, "preview.summary");
  const off = await disabledAgentScope(input.tenantId, agent.id, agent.module, agent.workflows);
  if (off) throw new AgentError("AGENT_DISABLED", 423, `Agent runs are switched off (${off}).`);

  return runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? undefined;
    const [proposal] = await AiActionProposal.create([{
      tenantId: input.tenantId,
      userId: input.requestedBy && mongoose.isValidObjectId(input.requestedBy) ? input.requestedBy : undefined,
      module: agent.module,
      agentId: agent.id,
      actionType: input.kind,
      params: input.params,
      preview: input.preview,
      subject: input.subject,
      confidence: input.confidence,
      expiresAt: new Date(Date.now() + PROPOSAL_TTL_MS),
    }], { session });
    const [item] = await AiAttentionItem.create([{
      ...attentionFields({ ...input, agentId: agent.id, kind: "proposal", module: agent.module, title: input.preview.summary, why: input.preview.reason ?? agent.proposes }),
      proposalId: proposal._id,
      dedupeKey: `proposal:${proposal._id}`,
    }], { session });
    return { proposal, attentionItem: item };
  });
}

function attentionFields(i: {
  tenantId: string; agentId: string; kind: AttentionKind; module: string; title: string; why: string; subject: Subject;
  severity?: AttentionSeverity; amountMinor?: number; assignee?: { userId?: string; role?: string }; dueAt?: Date;
  preview?: { evidence?: Array<{ label: string; ref?: string }> };
}) {
  const severity = i.severity ?? "info";
  return {
    tenantId: i.tenantId,
    workflowId: i.agentId,
    kind: i.kind,
    module: i.module,
    subject: i.subject,
    severity,
    priority: SEVERITY_TO_PRIORITY[severity],
    what: i.title,
    why: i.why,
    evidence: (i.preview?.evidence ?? []).map((e) => ({ kind: "evidence", ref: e.ref ?? "", label: e.label })),
    amountMinor: i.amountMinor,
    impactAmount: i.amountMinor === undefined ? undefined : i.amountMinor / 100,
    assignee: i.assignee && (i.assignee.userId || i.assignee.role)
      ? { ...(i.assignee.userId && mongoose.isValidObjectId(i.assignee.userId) ? { userId: i.assignee.userId } : {}), ...(i.assignee.role ? { role: i.assignee.role } : {}) }
      : undefined,
    due: i.dueAt,
    state: "open" as const,
    createdBy: { kind: "agent", id: i.agentId },
  };
}

/** Exceptions, anomalies, SLA breaches and approvals: one open item per `dedupeKey` (a repeat refreshes it). */
export async function raiseAttention(input: {
  tenantId: string; agentId: string; kind: Exclude<AttentionKind, "proposal">; dedupeKey: string; title: string; why: string; subject: Subject;
  severity?: AttentionSeverity; amountMinor?: number; assignee?: { userId?: string; role?: string }; dueAt?: Date;
  approvalRequestId?: string; evidence?: Array<{ label: string; ref?: string }>;
}) {
  const agent = getAgent(input.agentId);
  if (!agent) throw new AgentError("AGENT_UNKNOWN", 404, `Unknown agent ${input.agentId}.`);
  const fields = attentionFields({ ...input, module: agent.module, preview: { evidence: input.evidence } });
  return AiAttentionItem.findOneAndUpdate(
    { tenantId: input.tenantId, dedupeKey: `${agent.id}:${input.dedupeKey}` },
    { $set: { ...fields, status: AI_ATTENTION_STATUS.OPEN, ...(input.approvalRequestId ? { approvalRequestId: input.approvalRequestId } : {}) }, $unset: { resolvedAt: 1, snoozedUntil: 1 } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
}

// ── Decide ────────────────────────────────────────────────────────────────────

type KernelTx = { session: mongoose.ClientSession | null; afterCommit: Array<() => Promise<void> | void> };

async function execute(p: IAiActionProposal, actor: KernelActor, tx?: KernelTx, auditExtra?: Record<string, unknown>, onAudit?: (a: any) => void): Promise<string | undefined> {
  const params = p.params as Record<string, any>;
  const id = String(p._id);
  const key = `proposal:${id}`;
  switch (p.actionType as ProposalKind) {
    case "create_doc": {
      if (params.docType === "finance.bill") {
        const bData = (params.data ?? {}) as Record<string, any>;
        const noQuantity = bData.poMatchStatus === "matched"
          ? (bData.invoiceLines ?? []).filter((l: any) => l.productId && !(Number(l.quantity) > 0)).map((l: any) => l.name)
          : [];
        if (noQuantity.length) {
          throw new AgentError("QUANTITY_REQUIRED", 422, `The bill gives no quantity for ${noQuantity.join(", ")}, so it can't be matched to its purchase order. Reject this and enter the bill with its quantity.`);
        }
        const postingTx = tx
          ? { session: tx.session ?? null, afterCommit: tx.afterCommit as unknown as Array<() => Promise<void>> }
          : null;
        const execBill = async (ptx: typeof postingTx) => {
          const overrideAcct = params.accountId && mongoose.isValidObjectId(params.accountId) ? new mongoose.Types.ObjectId(String(params.accountId)) : null;
          let resolvedPartnerId = mongoose.isValidObjectId(bData.partnerId) ? new mongoose.Types.ObjectId(bData.partnerId) : new mongoose.Types.ObjectId();
          let resolvedVendorId = bData.vendorId && mongoose.isValidObjectId(bData.vendorId) ? mongoose.Types.ObjectId.createFromHexString(String(bData.vendorId)) : undefined;
          const sessOpt = ptx?.session ? { session: ptx.session } : {};
          const [hasVendor, hasPartyRole] = await Promise.all([
            resolvedVendorId ? Vendor.exists({ _id: resolvedVendorId, tenantId: p.tenantId }).session(ptx?.session ?? null) : Vendor.exists({ _id: resolvedPartnerId, tenantId: p.tenantId }).session(ptx?.session ?? null),
            PartyRole.exists({ partyId: resolvedPartnerId, tenantId: p.tenantId, role: "vendor" }).session(ptx?.session ?? null),
          ]);
          if (!hasVendor && !hasPartyRole && typeof bData.vendorName === "string" && bData.vendorName.trim()) {
            const v = await Vendor.findOneAndUpdate(
              { tenantId: p.tenantId, name: bData.vendorName.trim() },
              { $setOnInsert: { tenantId: p.tenantId, name: bData.vendorName.trim(), category: "ap-clerk" } },
              { upsert: true, new: true, ...sessOpt },
            );
            if (v?._id) {
              resolvedVendorId = v._id as mongoose.Types.ObjectId;
              resolvedPartnerId = resolvedVendorId;
            }
          }
          const patchedInvoiceLines = (bData.invoiceLines ?? []).map((l: any, idx: number) =>
            idx === 0 && overrideAcct ? { ...l, accountId: overrideAcct } : { ...l },
          );
          const grniBill = { poReference: bData.poReference, purchaseOrderId: bData.purchaseOrderId, invoiceLines: patchedInvoiceLines };
          const grni = bData.poReference && bData.poMatchStatus === "matched"
            ? await allocateGrniToBill(grniBill, p.tenantId, ptx?.session ?? null, { poId: bData.purchaseOrderId })
            : null;
          const rawJournalLines = bData.journalLines ?? [];
          const patchedJournalLines: any[] = [];
          if (grni) {
            for (let idx = 0; idx < patchedInvoiceLines.length; idx++) {
              const src = rawJournalLines[idx] ?? {};
              const baseLine = idx === 0 && Number(src.debit ?? 0) > 0 && overrideAcct ? { ...src, accountId: overrideAcct } : { ...src };
              const clears = (Number(patchedInvoiceLines[idx]?.grniClearedMinor) || 0) / 100;
              const rest = Number(((Number(baseLine.debit) || 0) - clears).toFixed(2));
              if (clears > 0) {
                patchedJournalLines.push({ accountId: grni._id, label: `Goods received: ${patchedInvoiceLines[idx].name || bData.name}`, debit: clears, credit: 0 });
              }
              if (rest !== 0 || clears === 0) {
                patchedJournalLines.push({ ...baseLine, debit: Math.max(rest, 0), credit: Math.max(-rest, 0) });
              }
            }
            for (const extra of rawJournalLines.slice(patchedInvoiceLines.length)) {
              patchedJournalLines.push(
                bData.payableAccountId && String(extra.accountId) === String(bData.payableAccountId)
                  ? { ...extra, partnerId: resolvedPartnerId }
                  : { ...extra },
              );
            }
          } else {
            for (let idx = 0; idx < rawJournalLines.length; idx++) {
              const l = rawJournalLines[idx];
              let line = idx === 0 && Number(l.debit ?? 0) > 0 && overrideAcct ? { ...l, accountId: overrideAcct } : { ...l };
              if (bData.payableAccountId && String(line.accountId) === String(bData.payableAccountId)) {
                line = { ...line, partnerId: resolvedPartnerId };
              }
              patchedJournalLines.push(line);
            }
          }
          const fxRate = documentFxRate(bData);
          const journalTotal = patchedJournalLines.reduce((sum: number, l: any) => sum + (Number(l.debit) || 0), 0);
          if (fxRate !== 1 && Math.abs(journalTotal - Number(bData.amountTotal ?? 0) * fxRate) > 0.01) {
            throw new PaymentValidationError(`The journal must be in INR: bill total × ${fxRate}.`);
          }
          const billDoc = await Invoice.create(
            [
              {
                tenantId: p.tenantId,
                name: bData.name ?? `BILL/${String(p._id).slice(-6).toUpperCase()}`,
                partnerId: resolvedPartnerId,
                ...(resolvedVendorId ? { vendorId: resolvedVendorId } : {}),
                invoiceDate: new Date(bData.invoiceDate ?? Date.now()),
                dueDate: new Date(bData.dueDate ?? Date.now()),
                state: "posted",
                moveType: "in_invoice",
                invoiceLines: patchedInvoiceLines,
                currencyId: normalizeCurrency(bData.currencyId),
                exchangeRate: fxRate,
                payableAccountId: bData.payableAccountId && mongoose.isValidObjectId(bData.payableAccountId) ? new mongoose.Types.ObjectId(bData.payableAccountId) : undefined,
                amountUntaxed: Number(bData.amountUntaxed ?? 0),
                amountTax: Number(bData.amountTax ?? 0),
                amountTotal: Number(bData.amountTotal ?? 0),
                amountResidual: Number(bData.amountTotal ?? 0),
                paymentState: "not_paid",
                ...(bData.purchaseOrderId && mongoose.isValidObjectId(bData.purchaseOrderId) ? { purchaseOrderId: new mongoose.Types.ObjectId(bData.purchaseOrderId) } : {}),
                ...(bData.poReference ? { poReference: bData.poReference } : {}),
                ...(bData.grnReference ? { grnReference: bData.grnReference } : {}),
                ...(bData.poMatchStatus === "matched" || bData.poMatchStatus === "mismatch" ? { poMatchStatus: bData.poMatchStatus } : {}),
                createdBy: mongoose.isValidObjectId(actor.id) ? new mongoose.Types.ObjectId(actor.id) : new mongoose.Types.ObjectId(),
              },
            ],
            ptx?.session ? { session: ptx.session } : {},
          );
          const inv = billDoc[0];
          const billJe = await createPostedJournalEntry(
            {
              tenantId: p.tenantId,
              voucherType: "purchase",
              origin: "purchase",
              header: {
                date: new Date(bData.invoiceDate ?? Date.now()),
                journalType: "purchase",
                ref: bData.name ?? `Vendor Bill ${String(inv._id)}`,
              },
              lineIds: patchedJournalLines,
              createdBy: mongoose.isValidObjectId(actor.id) ? actor.id : undefined,
              actors: {
                requestedBy: p.agentId ? { kind: "agent", id: p.agentId } : undefined,
                approvedBy: { kind: actor.kind, id: actor.id, name: actor.name },
                postedBy: { kind: actor.kind, id: actor.id, name: actor.name },
              },
              proposalId: id,
            },
            ptx,
            { isAgent: true },
          );
          await Invoice.updateOne({ _id: inv._id, tenantId: p.tenantId }, { $set: { journalId: billJe._id } }, { session: ptx?.session ?? undefined });
          const amountMinor = Math.round(Number(bData.amountTotal ?? 0) * 100) || undefined;
          const auditRow = await appendAudit({
            tenantId: p.tenantId,
            objectType: "finance.bill",
            objectId: inv._id as mongoose.Types.ObjectId,
            docNumber: inv.name,
            action: "create",
            toState: "posted",
            actor: { kind: actor.kind, id: actor.id, ...(actor.name ? { name: actor.name } : {}) },
            agent: { agentId: p.agentId ?? "ap-clerk", autonomous: false, amountMinor, undo: { action: "cancel" } },
            session: ptx?.session ?? null,
          });
          onAudit?.(auditRow);
          return `finance.bill:${String(inv._id)}`;
        };
        return postingTx
          ? execBill(postingTx)
          : runFinancialTransaction((rt) =>
              execBill({ session: rt?.session ?? null, afterCommit: (rt?.afterCommit ?? []) as unknown as Array<() => Promise<void>> }),
            );
      }
      if (params.docType === "finance.journal") {
        const jData = (params.data ?? {}) as Record<string, any>;
        const postInput: Omit<JournalPostingInput, "status" | "voucherStatus"> & { voucherType: any } = {
          tenantId: p.tenantId,
          voucherType: jData.voucherType ?? "journal",
          origin: jData.origin ?? "expenses",
          header: {
            date: new Date(jData.header?.date ?? Date.now()),
            journalType: jData.header?.journalType ?? "general",
            ref: jData.header?.ref,
          },
          lineIds: jData.lineIds ?? [],
          createdBy: mongoose.isValidObjectId(actor.id) ? actor.id : undefined,
          actors: {
            requestedBy: p.agentId ? { kind: "agent", id: p.agentId } : undefined,
            approvedBy: { kind: actor.kind, id: actor.id, name: actor.name },
            postedBy: { kind: actor.kind, id: actor.id, name: actor.name },
          },
          proposalId: id,
        };
        const postingTx = tx
          ? { session: tx.session ?? null, afterCommit: tx.afterCommit as unknown as Array<() => Promise<void>> }
          : null;
        const entry = await createPostedJournalEntry(postInput, postingTx, { isAgent: true });
        const amountMinor = Number((p.preview as Record<string, any>)?.amountMinor ?? 0) || undefined;
        const auditRow = await appendAudit({
          tenantId: p.tenantId,
          objectType: "finance.journal",
          objectId: entry._id as mongoose.Types.ObjectId,
          docNumber: entry.header?.name,
          action: "create",
          toState: "posted",
          actor: { kind: actor.kind, id: actor.id, ...(actor.name ? { name: actor.name } : {}) },
          agent: { agentId: p.agentId, autonomous: false, amountMinor, undo: { action: "reverse_journal" } },
          session: tx?.session ?? null,
        });
        onAudit?.(auditRow);
        return `finance.journal:${String(entry._id)}`;
      }
      const { doc, audit } = await createDocument({ tenantId: p.tenantId, docType: params.docType, data: params.data, actor, idempotencyKey: key, proposalId: id, ...tx, auditExtra });
      onAudit?.(audit);
      return `${params.docType}:${String((doc as { _id?: unknown })?._id ?? "")}`;
    }
    case "transition": {
      if (params.docType === "finance.journal" && params.action === "correct") {
        const execCorrect = async (t: KernelTx | null) => {
          const postingTx = t
            ? { session: t.session ?? null, afterCommit: t.afterCommit as unknown as Array<() => Promise<void>> }
            : null;
          const rev = await reverseJournal(
            p.tenantId,
            params.docId,
            {
              date: new Date(params.reverseDate ?? Date.now()),
              ref: String(params.reverseRef ?? `Correction reversal for proposal ${id}`),
              createdBy: mongoose.isValidObjectId(actor.id) ? actor.id : undefined,
            },
            postingTx,
          );
          let replacementId: string | undefined;
          if (params.replacement && typeof params.replacement === "object") {
            const repData = params.replacement as Record<string, any>;
            const rep = await createPostedJournalEntry(
              {
                tenantId: p.tenantId,
                voucherType: repData.voucherType ?? "journal",
                origin: repData.origin ?? "manual",
                header: {
                  date: new Date(repData.header?.date ?? Date.now()),
                  journalType: repData.header?.journalType ?? "general",
                  ref: repData.header?.ref ?? `Replacement for ${rev.header?.name ?? params.docId}`,
                },
                lineIds: repData.lineIds ?? [],
                createdBy: mongoose.isValidObjectId(actor.id) ? actor.id : undefined,
                actors: {
                  requestedBy: p.agentId ? { kind: "agent", id: p.agentId } : undefined,
                  approvedBy: { kind: actor.kind, id: actor.id, name: actor.name },
                  postedBy: { kind: actor.kind, id: actor.id, name: actor.name },
                },
                proposalId: id,
              },
              postingTx,
              { isAgent: true },
            );
            replacementId = String(rep._id);
          }
          return replacementId ? `finance.journal:${replacementId}` : `finance.journal:${String(rev._id)}`;
        };
        return tx ? execCorrect(tx) : runFinancialTransaction((rt) => execCorrect({ session: rt?.session ?? null, afterCommit: rt?.afterCommit ?? [] }));
      }
      if (params.docType === "finance.bank_match") {
        const { matchBankLine, reconcileBankLineManyToOne } = await import("@/lib/accounting/bankReconcile");
        const pl = (params.payload ?? {}) as { lineId?: string; targets?: Array<{ journalEntryId: string; journalLineId: string }> };
        const targets = Array.isArray(pl.targets) ? pl.targets : [];
        if (targets.length === 1) {
          await matchBankLine({
            tenantId: p.tenantId,
            userId: actor.id,
            statementId: String(params.docId),
            lineId: String(pl.lineId ?? ""),
            journalEntryId: targets[0].journalEntryId,
            journalLineId: targets[0].journalLineId,
          });
        } else {
          await reconcileBankLineManyToOne({
            tenantId: p.tenantId,
            userId: actor.id,
            statementId: String(params.docId),
            lineId: String(pl.lineId ?? ""),
            targets,
          });
        }
        const audit = await appendAudit({
          tenantId: p.tenantId,
          objectType: "finance.bank_match",
          objectId: new mongoose.Types.ObjectId(String(params.docId)),
          action: String(params.action || "reconcile"),
          fromState: "unreconciled",
          toState: "reconciled",
          actor: { kind: actor.kind, id: actor.id, ...(actor.name ? { name: actor.name } : {}) },
          after: { lineId: pl.lineId, targets },
        });
        onAudit?.(audit);
        return `finance.bank_match:${params.docId}`;
      }
      // Not `onAudit?.(await …)`: optional call would skip the transition itself when onAudit is unset.
      const { audit } = await transition({ tenantId: p.tenantId, docType: params.docType, docId: params.docId, action: params.action, payload: params.payload, actor, idempotencyKey: key, proposalId: id, reason: `Approved proposal from ${p.agentId}`, ...tx, auditExtra });
      onAudit?.(audit);
      return `${params.docType}:${params.docId}`;
    }
    case "schedule":
      if (params.docType === "hr.leave_approve") {
        const { applyLeaveDecision } = await import("@/lib/hr/attendanceAndLeave");
        const fields = (params.fields ?? {}) as { decision?: "approve" | "reject" | "cancel"; reason?: string };
        await applyLeaveDecision({
          tenantId: p.tenantId,
          leaveRequestId: String(params.docId),
          decision: fields.decision ?? "approve",
          actorId: actor.id,
          reason: fields.reason,
        });
        return `hr.leave:${params.docId}`;
      }
      if (params.docType === "hr.attendance_regularise") {
        const { regulariseAttendanceDay } = await import("@/lib/hr/attendanceAndLeave");
        const fields = (params.fields ?? {}) as Record<string, any>;
        await regulariseAttendanceDay({
          tenantId: p.tenantId,
          employeeId: String(fields.employeeId ?? params.docId),
          date: fields.date,
          status: fields.status ?? "present",
          leaveType: fields.leaveType,
          checkIn: fields.checkIn,
          checkOut: fields.checkOut,
          notes: fields.notes,
          actorId: actor.id,
        });
        return `hr.attendance:${params.docId}`;
      }
      if (params.docType === "finance.posting_rule") {
        const res = await promoteCodingMemoryToPostingRule(p.tenantId, String(params.docId), actor);
        return `finance.posting_rule:${String((res.postingRule as { _id?: unknown })._id ?? params.docId)}`;
      }
      if (params.docType === "sales.credit_hold") {
        const { appendAudit } = await import("@/lib/audit/chain");
        await appendAudit({
          tenantId: p.tenantId,
          objectType: "Customer",
          objectId: mongoose.isValidObjectId(params.docId) ? params.docId : p._id,
          docNumber: String(p.subject?.label ?? params.docId),
          action: "sales.credit_hold_approved",
          fromState: "active",
          toState: "credit_hold_proposed",
          actor: { kind: "user", id: actor.id, ...(actor.name ? { name: actor.name } : {}) },
          after: (params.fields ?? {}) as Record<string, unknown>,
        });
        return `sales.credit_hold:${params.docId}`;
      }
      await patchDocument({ tenantId: p.tenantId, docType: params.docType, docId: params.docId, patch: params.fields, actor });
      return `${params.docType}:${params.docId}`;
    case "update_master": {
      if (params.master === "party" && params.op === "merge") {
        // Same gate as POST /api/v2/masters/parties/merge (D35).
        if (!["admin", "master-admin", "finance"].includes(actor.role ?? "")) throw new AgentError("FORBIDDEN", 403, "Only admin or finance roles may merge parties.");
        await mergeParties({ tenantId: p.tenantId, survivorId: params.survivorId, duplicateId: params.duplicateId });
        return `party:${params.survivorId}`;
      }
      if (params.master === "party") {
        const updated = await updatePartyFields(p.tenantId, params.partyId, params.fields);
        if (!updated) throw new AgentError("NOT_FOUND", 404, "Party not found.");
        return `party:${params.partyId}`;
      }
      const item: any = await upsertItem({ ...params.item, tenantId: p.tenantId });
      return `item:${String(item?._id ?? params.item.code)}`;
    }
    case "message_draft":
      // Sent only on approval: the outbox delivers it to the messaging handler; the proposal itself never sends.
      await runFinancialTransaction(async (tx) => {
        await enqueueBusinessEvent({
          tenantId: p.tenantId,
          eventKey: "agent.message.approved",
          idempotencyKey: key,
          session: tx?.session ?? null,
          payload: {
            version: 1, proposalId: id, agentId: p.agentId ?? "unknown", channel: params.channel, to: params.to,
            ...(params.subject ? { subject: params.subject } : {}), body: params.body,
            ...(params.relatedTo ? { relatedTo: params.relatedTo } : {}), approvedBy: actor.id, occurredAt: new Date().toISOString(),
          },
        });
      });
      return `message:${id}`;
    default:
      throw new AgentError("KIND_NOT_ALLOWED", 422, `No handler for ${p.actionType}.`);
  }
}

export async function decideProposal(input: {
  tenantId: string; proposalId: string; decision: "approve" | "reject"; actor: KernelActor; edits?: Record<string, unknown>;
  /** PLT-14 apply key: a repeated apply with the same key returns the executed proposal. */
  applyKey?: string;
  /** S6-EXP-06: human decision duration in milliseconds (optional client-reported review duration). */
  reviewMs?: number;
  /** EXP-AT-008: "Do this automatically next time" sets CodingMemory.autoApprovePattern on approval. */
  rememberPattern?: boolean;
}) {
  if (!mongoose.isValidObjectId(input.proposalId)) throw new AgentError("NOT_FOUND", 404, "Proposal not found.");
  const existing = await AiActionProposal.findOne({ _id: input.proposalId, tenantId: input.tenantId }).lean<IAiActionProposal | null>();
  if (!existing) throw new AgentError("NOT_FOUND", 404, "Proposal not found.");
  if (!canSeeModule(input.actor.role, existing.module)) throw new AgentError("FORBIDDEN", 403, `Your role cannot decide ${existing.module} proposals.`);
  // SEC-01 / G6 (FTG p. 55, B6): the requester never approves their own proposal; agents count as requesters.
  if (input.decision === "approve" && (input.actor.kind === "agent" || (existing.userId && String(existing.userId) === String(input.actor.id)))) {
    throw new AgentError("SOD_VIOLATION", 403, "Maker-checker violation: the requester cannot approve their own proposal.");
  }

  const params = input.edits ? { ...(existing.params as Record<string, unknown>), ...input.edits } : existing.params;
  if (input.edits) validateParams(existing.actionType as ProposalKind, params as Record<string, unknown>);
  const decidedBy = { id: input.actor.id, ...(input.actor.name ? { name: input.actor.name } : {}) };

  // Claim atomically: a proposal is decided once, and never after it expires.
  const claimed = await AiActionProposal.findOneAndUpdate(
    { _id: existing._id, tenantId: input.tenantId, status: AI_ACTION_STATUS.PROPOSED, expiresAt: { $gt: new Date() } },
    { $set: { status: input.decision === "approve" ? AI_ACTION_STATUS.CONFIRMED : AI_ACTION_STATUS.REJECTED, params, decidedBy, decidedAt: new Date(), ...(input.applyKey ? { applyKey: input.applyKey } : {}) }, $unset: { lastError: 1 } },
    { new: true },
  );
  if (!claimed) {
    const now = await AiActionProposal.findOne({ _id: existing._id, tenantId: input.tenantId }).lean<IAiActionProposal | null>();
    if (input.applyKey && now?.status === AI_ACTION_STATUS.EXECUTED && now.applyKey === input.applyKey) return { proposal: now, replayed: true };
    throw new AgentError("ALREADY_DECIDED", 409, "This proposal was already decided or has expired.");
  }
  // SEC-01: every proposal decision is on the hash chain.
  await appendAudit({
    tenantId: input.tenantId, objectType: "proposal", objectId: claimed._id, action: input.decision, fromState: AI_ACTION_STATUS.PROPOSED,
    toState: String(claimed.status), actor: { kind: input.actor.kind, id: input.actor.id, ...(input.actor.name ? { name: input.actor.name } : {}) },
    after: { agentId: claimed.agentId, actionType: claimed.actionType, edited: Boolean(input.edits && Object.keys(input.edits).length) },
  });

  // PLT-14 checkpoint: an agent action that stopped for a person (applyAsAgent).
  const autonomy = (claimed.preview as Record<string, any>)?.autonomy as
    | { docType: string; action: string; policyVersion?: number; agentAudit: Record<string, any> }
    | undefined;
  const editedKeys = input.edits ? Object.keys(input.edits) : [];
  const edited = editedKeys.length > 0;
  const editCount = editedKeys.length;
  const humanReviewMs =
    typeof input.reviewMs === "number" && Number.isFinite(input.reviewMs) && input.reviewMs >= 0
      ? Math.min(86_400_000, Math.round(input.reviewMs))
      : existing.openedAt
        ? Math.max(0, Date.now() - new Date(existing.openedAt).getTime())
        : undefined;
  const outcome = (o: "approved" | "edited" | "rejected") =>
    autonomy && recordOutcome({
      tenantId: input.tenantId, agentId: String(claimed.agentId), docType: autonomy.docType, action: autonomy.action,
      trustKeys: autonomy.agentAudit.trustKeys ?? ["kind"], outcome: o, amountMinor: autonomy.agentAudit.amountMinor,
      run: { model: autonomy.agentAudit.model, promptVersion: autonomy.agentAudit.promptVersion }, policyVersion: autonomy.policyVersion,
    });

  const closeItem = (status: string) =>
    AiAttentionItem.updateMany({ tenantId: input.tenantId, proposalId: claimed._id }, { $set: { state: "done", status, resolvedAt: new Date() } });

  if (input.decision === "reject") {
    await AiActionProposal.updateOne(
      { _id: claimed._id },
      { $set: { editCount, ...(humanReviewMs !== undefined ? { humanReviewMs } : {}) } },
    );
    await outcome("rejected");
    await closeItem(AI_ATTENTION_STATUS.DISMISSED);
    await trackMetric("human.decision.edits", editCount, { tenantId: input.tenantId, agentId: claimed.agentId, decision: "reject" });
    if (humanReviewMs !== undefined) {
      await trackMetric("human.decision.review_ms", humanReviewMs, { tenantId: input.tenantId, agentId: claimed.agentId, decision: "reject" });
    }
    return { proposal: { ...claimed.toObject(), editCount, ...(humanReviewMs !== undefined ? { humanReviewMs } : {}) } };
  }

  let resultRef: string | undefined;
  try {
    if (autonomy && (claimed.actionType === "create_doc" || claimed.actionType === "transition")) {
      // SoD, the preview check and the kernel call in one transaction (p. 19): a mismatch writes nothing.
      const expected = (claimed.preview as Record<string, any>).effects as Effects | undefined;
      resultRef = await runFinancialTransaction(async (tx) => {
        let audit: any;
        const ref = await execute(claimed, input.actor, { session: tx?.session ?? null, afterCommit: tx?.afterCommit ?? [] }, { agent: { ...autonomy.agentAudit, autonomous: false } }, (a) => { audit = a; });
        if (expected && audit && !sameEffects(expected, effectsOf(autonomy.docType, audit), edited)) {
          throw new AgentError("PREVIEW_MISMATCH", 409, "The real effects differ from the preview; nothing was written.");
        }
        return ref;
      });
    } else {
      resultRef = await execute(claimed, input.actor);
    }
  } catch (err) {
    // Release the claim so the person can fix the cause (or edit) and approve again; the idempotency key prevents a double write.
    await AiActionProposal.updateOne({ _id: claimed._id, status: AI_ACTION_STATUS.CONFIRMED }, { $set: { status: AI_ACTION_STATUS.PROPOSED, lastError: String((err as Error)?.message ?? err).slice(0, 500) }, $unset: { decidedBy: 1, decidedAt: 1 } });
    throw err;
  }
  const done = await AiActionProposal.findOneAndUpdate(
    { _id: claimed._id },
    { $set: { status: AI_ACTION_STATUS.EXECUTED, executedAt: new Date(), resultRef, editCount, ...(humanReviewMs !== undefined ? { humanReviewMs } : {}) } },
    { new: true },
  ).lean();
  await outcome(edited ? "edited" : "approved");
  await closeItem(AI_ATTENTION_STATUS.RESOLVED);

  // S6-EXP-05 / EXP-AT-008: record approved or edited vendor coding in CodingMemory cleanly.
  const codingMeta = (claimed.preview as Record<string, any>)?.coding as
    | { partnerKey?: string; partnerLabel?: string; description?: string; accountId?: string; accountCode?: string; accountName?: string; tdsSection?: string }
    | undefined;
  const editedAcct =
    (input.edits?.accountId as string | undefined) ??
    ((input.edits?.data as Record<string, any> | undefined)?.accountId as string | undefined);
  const targetAccountId = editedAcct ?? codingMeta?.accountId;
  if (codingMeta?.partnerKey && targetAccountId && mongoose.isValidObjectId(targetAccountId)) {
    await recordCodingDecision({
      tenantId: input.tenantId,
      partnerKey: codingMeta.partnerKey,
      partnerLabel: codingMeta.partnerLabel,
      description: codingMeta.description ?? codingMeta.partnerLabel ?? "*",
      accountId: targetAccountId,
      accountCode: codingMeta.accountCode,
      accountName: codingMeta.accountName,
      tdsSection: codingMeta.tdsSection,
      isEdit: edited || Boolean(editedAcct),
      rememberPattern: Boolean(input.rememberPattern),
    }).catch(() => undefined);
  }

  await trackMetric("human.decision.edits", editCount, { tenantId: input.tenantId, agentId: claimed.agentId, decision: "approve" });
  if (humanReviewMs !== undefined) {
    await trackMetric("human.decision.review_ms", humanReviewMs, { tenantId: input.tenantId, agentId: claimed.agentId, decision: "approve" });
  }
  return { proposal: done };
}

// ── Inbox ─────────────────────────────────────────────────────────────────────

export type InboxState = "open" | "snoozed" | "done";

/** Visibility: admins see everything; others see items assigned to them or their role, and unassigned items of modules their role works in. */
export function inboxFilter(tenantId: string, user: { id: string; role?: string }, q: { module?: string; kind?: string; state?: InboxState } = {}) {
  const now = new Date();
  const and: Record<string, unknown>[] = [{ tenantId }];
  if (q.module) and.push({ module: q.module === "finance" ? { $in: ["finance", null] } : q.module });
  if (q.kind) and.push({ kind: q.kind === "exception" ? { $in: ["exception", null] } : q.kind });
  const state = q.state ?? "open";
  // Finance items written before PLT-10 carry only `status`; a non-open status counts as done.
  if (state === "done") and.push({ $or: [{ state: "done" }, { status: { $ne: AI_ATTENTION_STATUS.OPEN } }] });
  else if (state === "snoozed") and.push({ status: AI_ATTENTION_STATUS.OPEN, state: "snoozed", snoozedUntil: { $gt: now } });
  else and.push({ status: AI_ATTENTION_STATUS.OPEN, $or: [{ state: { $in: ["open", null] } }, { state: "snoozed", snoozedUntil: { $lte: now } }] });

  if (!["admin", "master-admin"].includes(user.role ?? "")) {
    const modules = INBOX_MODULES.filter((m) => canSeeModule(user.role, m));
    and.push({
      $or: [
        ...(mongoose.isValidObjectId(user.id) ? [{ "assignee.userId": new mongoose.Types.ObjectId(user.id) }] : []),
        ...(user.role ? [{ "assignee.role": user.role }] : []),
        { "assignee.userId": { $exists: false }, "assignee.role": { $exists: false }, module: { $in: [...modules, ...(modules.includes("finance") ? [null] : [])] } },
      ],
    });
  }
  return { $and: and };
}

export async function listInbox(tenantId: string, user: { id: string; role?: string }, q: { module?: string; kind?: string; state?: InboxState; limit?: number } = {}) {
  const items = await AiAttentionItem.find(inboxFilter(tenantId, user, q))
    .sort({ createdAt: -1 })
    .limit(Math.min(Math.max(q.limit ?? 50, 1), 200))
    .lean<Array<Record<string, any>>>();
  const ids = items.map((i) => i.proposalId).filter(Boolean);
  const proposals = ids.length ? await AiActionProposal.find({ tenantId, _id: { $in: ids } }).lean<Array<Record<string, any>>>() : [];
  const byId = new Map(proposals.map((p) => [String(p._id), p]));
  return items.map((i): Record<string, any> => ({
    ...i,
    module: i.module ?? "finance",
    kind: i.kind ?? "exception",
    severity: i.severity ?? (i.priority === "critical" || i.priority === "high" ? "critical" : i.priority === "medium" ? "warn" : "info"),
    proposal: i.proposalId ? byId.get(String(i.proposalId)) ?? null : null,
  }));
}

export async function updateInboxItem(tenantId: string, user: { id: string; role?: string }, itemId: string, action: { op: "snooze"; until: Date } | { op: "done" } | { op: "reopen" }) {
  if (!mongoose.isValidObjectId(itemId)) throw new AgentError("NOT_FOUND", 404, "Item not found.");
  // Visible to this user, in any state.
  const visible = inboxFilter(tenantId, user, { state: "open" }).$and.filter((c) => !("status" in c));
  const filter = { $and: [...visible, { _id: new mongoose.Types.ObjectId(itemId) }] };
  const item = await AiAttentionItem.findOne(filter).lean<Record<string, any> | null>();
  if (!item) throw new AgentError("NOT_FOUND", 404, "Item not found.");
  if (item.proposalId && action.op !== "snooze") throw new AgentError("DECIDE_PROPOSAL", 409, "Approve or reject the proposal to close or reopen this item.");
  const set =
    action.op === "snooze" ? { state: "snoozed", snoozedUntil: action.until }
    : action.op === "done" ? { state: "done", status: AI_ATTENTION_STATUS.RESOLVED, resolvedAt: new Date() }
    : { state: "open", status: AI_ATTENTION_STATUS.OPEN };
  return AiAttentionItem.findOneAndUpdate({ _id: item._id, tenantId }, { $set: set, ...(action.op === "reopen" ? { $unset: { snoozedUntil: 1, resolvedAt: 1 } } : {}) }, { new: true }).lean();
}

export const MAX_BULK_DECIDE = 200;

export interface BulkDecideItemInput {
  proposalId: string;
  decision?: "approve" | "reject";
  edits?: Record<string, unknown>;
  reviewMs?: number;
  rememberPattern?: boolean;
  applyKey?: string;
}

export interface BulkDecideItemResult {
  proposalId: string;
  ok: boolean;
  status: number;
  code?: string;
  error?: string;
  proposal?: unknown;
  replayed?: boolean;
}

/**
 * Batch 6D (`POST /api/v2/proposals/bulk-decide`): decides up to 200 proposals while preserving
 * per-item maker-checker SoD (`SOD_VIOLATION`), role checks, value caps, and human-time telemetry.
 */
export async function bulkDecideProposals(input: {
  tenantId: string;
  actor: KernelActor;
  ids?: string[];
  decision?: "approve" | "reject";
  editsById?: Record<string, Record<string, unknown>>;
  items?: BulkDecideItemInput[];
  reviewMs?: number;
  rememberPattern?: boolean;
  applyKeyPrefix?: string;
}): Promise<{
  total: number;
  succeeded: number;
  failed: number;
  results: BulkDecideItemResult[];
  rubberStampFlagged?: boolean;
  rubberStampItemId?: string;
}> {
  const bulkStartedAt = Date.now();
  const entries: BulkDecideItemInput[] = Array.isArray(input.items)
    ? input.items
    : (input.ids ?? []).map((id) => ({
        proposalId: id,
        decision: input.decision,
        edits: input.editsById?.[id],
        rememberPattern: input.rememberPattern,
      }));

  if (entries.length === 0) {
    throw new AgentError("BAD_REQUEST", 400, "Provide at least 1 proposal to decide.");
  }
  if (entries.length > MAX_BULK_DECIDE) {
    throw new AgentError("BATCH_TOO_LARGE", 422, `Cannot bulk-decide more than ${MAX_BULK_DECIDE} proposals at once.`);
  }

  const perItemReviewMs =
    typeof input.reviewMs === "number" && Number.isFinite(input.reviewMs) && input.reviewMs >= 0
      ? Math.max(1, Math.round(input.reviewMs / entries.length))
      : undefined;

  const results: BulkDecideItemResult[] = [];
  const rsInputs: Array<{
    proposalId: string;
    decision: string;
    ok: boolean;
    reviewMs?: number;
    edited?: boolean;
  }> = [];
  let succeeded = 0;
  let failed = 0;

  for (const entry of entries) {
    const decision = entry.decision ?? input.decision;
    if (decision !== "approve" && decision !== "reject") {
      failed += 1;
      results.push({ proposalId: entry.proposalId, ok: false, status: 400, code: "BAD_REQUEST", error: "decision must be approve or reject." });
      continue;
    }
    try {
      const itemReviewMs = entry.reviewMs ?? perItemReviewMs;
      const res = await decideProposal({
        tenantId: input.tenantId,
        proposalId: entry.proposalId,
        decision,
        actor: input.actor,
        edits: entry.edits,
        applyKey: entry.applyKey ?? (input.applyKeyPrefix ? `${input.applyKeyPrefix}:${entry.proposalId}` : undefined),
        reviewMs: itemReviewMs,
        rememberPattern: entry.rememberPattern ?? input.rememberPattern,
      });
      succeeded += 1;
      results.push({ proposalId: entry.proposalId, ok: true, status: 200, proposal: res.proposal, replayed: (res as any).replayed });
      rsInputs.push({
        proposalId: entry.proposalId,
        decision,
        ok: true,
        reviewMs: itemReviewMs,
        edited: Boolean(entry.edits && Object.keys(entry.edits).length > 0),
      });
    } catch (err) {
      failed += 1;
      if (err instanceof AgentError) {
        results.push({ proposalId: entry.proposalId, ok: false, status: err.status, code: err.code, error: err.message });
      } else {
        results.push({
          proposalId: entry.proposalId,
          ok: false,
          status: 500,
          code: "INTERNAL_ERROR",
          error: err instanceof Error ? err.message : "Failed to decide proposal.",
        });
      }
    }
  }

  await trackMetric("human.bulk_decide.count", entries.length, {
    tenantId: input.tenantId,
    succeeded: String(succeeded),
    failed: String(failed),
  }).catch(() => undefined);

  const wallElapsedMs = Math.max(1, Date.now() - bulkStartedAt);
  const { detectAndFlagRubberStamps } = await import("@/lib/agents/demotion");
  const rsCheck = await detectAndFlagRubberStamps({
    tenantId: input.tenantId,
    actorId: input.actor.id,
    actorRole: input.actor.role,
    approvals: rsInputs,
    fallbackAvgMs:
      perItemReviewMs === undefined ? Math.max(1, Math.round(wallElapsedMs / entries.length)) : undefined,
  }).catch(() => ({ flagged: false, attentionItemId: undefined }));

  return {
    total: entries.length,
    succeeded,
    failed,
    results,
    rubberStampFlagged: rsCheck.flagged,
    ...(rsCheck.attentionItemId ? { rubberStampItemId: rsCheck.attentionItemId } : {}),
  };
}
