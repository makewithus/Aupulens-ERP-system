import mongoose from "mongoose";
import connectDB from "@/lib/db";
import PeriodClosing from "@/models/finance/PeriodClosing";
import JournalEntry from "@/models/finance/JournalEntry";
import AiActionProposal from "@/models/ai/AiActionProposal";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import AiSchedule, { AI_SCHEDULE_PERIOD_STATUS, AI_SCHEDULE_TYPE } from "@/models/ai/AiSchedule";
import PlatformApprovalPolicy, { PlatformApprovalRequest } from "@/models/platform/ApprovalPolicy";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { buildPostedJournalReport, getAccountTransactionDetail, type ReportGroup } from "@/lib/accounting/reports";
import { computeAndPersistCloseReadiness, type CloseReadinessComputation } from "@/lib/aiRuntime/closeReadiness/compute";
import { appendAudit } from "@/lib/audit/chain";
import { createApprovalRequestForPolicy, decideApprovalRequest } from "@/lib/workflows/approvals";
import { propose, raiseAttention } from "@/lib/agents/proposals";
import { hasPermission } from "@/lib/platform/access/permissions";
import {
  AI_ATTENTION_STATUS,
  DOCUMENT_STATUS,
  PERIOD_CLOSING_STATUS,
} from "@/lib/constants/statuses";
import type { KernelActor } from "@/lib/kernel/types";
import { trackEvent } from "@/lib/platform/telemetry";

export const PERIOD_CLOSE_APPROVAL_POLICY_KEY = "finance.period_close.two_person";

const FINANCE_OPERATOR_ROLES = new Set([
  "admin",
  "master-admin",
  "master_admin",
  "owner",
  "finance",
  "accountant",
  "finance_manager",
]);

export class PeriodLockError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "PeriodLockError";
  }

  get body() {
    return {
      error: this.message,
      code: this.code,
      ...(this.extra ?? {}),
    };
  }
}

export function isFinanceOperatorRole(role: string | undefined): boolean {
  return Boolean(role && FINANCE_OPERATOR_ROLES.has(role.toLowerCase()));
}

export function formatPeriodKey(fiscalYear: number, month: number): string {
  return `${fiscalYear}-${String(month).padStart(2, "0")}`;
}

export function periodBounds(fiscalYear: number, month: number): {
  period: string;
  periodStart: Date;
  periodEnd: Date;
  priorYear: number;
  priorMonth: number;
  priorStart: Date;
  priorEnd: Date;
} {
  const periodStart = new Date(Date.UTC(fiscalYear, month - 1, 1, 0, 0, 0, 0));
  const periodEnd = new Date(Date.UTC(fiscalYear, month, 0, 23, 59, 59, 999));
  const priorMonth = month === 1 ? 12 : month - 1;
  const priorYear = month === 1 ? fiscalYear - 1 : fiscalYear;
  const priorStart = new Date(Date.UTC(priorYear, priorMonth - 1, 1, 0, 0, 0, 0));
  const priorEnd = new Date(Date.UTC(priorYear, priorMonth, 0, 23, 59, 59, 999));
  return {
    period: formatPeriodKey(fiscalYear, month),
    periodStart,
    periodEnd,
    priorYear,
    priorMonth,
    priorStart,
    priorEnd,
  };
}

export interface VarianceCommentaryItem {
  accountId: string;
  accountCode: string;
  accountName: string;
  group: ReportGroup;
  currentAmount: number;
  priorAmount: number;
  variance: number;
  varianceMinor: number;
  variancePct: number | null;
  topDriverLabel: string | null;
  commentary: string;
}

/**
 * Computes plain-language variance commentary comparing posted ledger balances of the target
 * period against the prior calendar month (reusing `buildPostedJournalReport` and line detail).
 */
export async function buildVarianceCommentary(
  tenantId: string,
  fiscalYear: number,
  month: number,
  maxItems = 8,
): Promise<VarianceCommentaryItem[]> {
  await connectDB();
  const bounds = periodBounds(fiscalYear, month);
  const [curReport, priorReport] = await Promise.all([
    buildPostedJournalReport({ tenantId, startDate: bounds.periodStart, endDate: bounds.periodEnd }),
    buildPostedJournalReport({ tenantId, startDate: bounds.priorStart, endDate: bounds.priorEnd }),
  ]);

  const groups: ReportGroup[] = ["income", "expense", "asset", "liability", "equity"];
  const diffs: Array<{
    accountId: string;
    accountCode: string;
    accountName: string;
    group: ReportGroup;
    currentAmount: number;
    priorAmount: number;
    variance: number;
    varianceMinor: number;
    variancePct: number | null;
  }> = [];

  for (const group of groups) {
    const curAccts = curReport[group]?.accounts ?? {};
    const prevAccts = priorReport[group]?.accounts ?? {};
    const keys = new Set([...Object.keys(curAccts), ...Object.keys(prevAccts)]);
    for (const k of keys) {
      const c = curAccts[k];
      const p = prevAccts[k];
      const curAmt = Number(c?.amount ?? 0);
      const prevAmt = Number(p?.amount ?? 0);
      const variance = Math.round((curAmt - prevAmt) * 100) / 100;
      const varianceMinor = Math.round(variance * 100);
      if (Math.abs(varianceMinor) < 100) continue; // Ignore sub-rupee rounding noise
      const variancePct =
        prevAmt !== 0 ? Math.round((variance / Math.abs(prevAmt)) * 1000) / 10 : null;
      const meta = c ?? p;
      diffs.push({
        accountId: meta.id,
        accountCode: meta.code ?? "",
        accountName: meta.name ?? meta.code ?? k,
        group,
        currentAmount: curAmt,
        priorAmount: prevAmt,
        variance,
        varianceMinor,
        variancePct,
      });
    }
  }

  diffs.sort((a, b) => Math.abs(b.varianceMinor) - Math.abs(a.varianceMinor));
  const top = diffs.slice(0, maxItems);

  const items: VarianceCommentaryItem[] = [];
  for (const d of top) {
    let topDriverLabel: string | null = null;
    try {
      const txLines = await getAccountTransactionDetail({
        tenantId,
        accountId: d.accountId,
        startDate: bounds.periodStart,
        endDate: bounds.periodEnd,
      });
      if (txLines.length > 0) {
        const sorted = [...txLines].sort((a, b) => Math.abs(b.signedAmount) - Math.abs(a.signedAmount));
        const lead = sorted[0];
        topDriverLabel = lead.partnerName || lead.label || lead.entryName || null;
      }
    } catch {
      topDriverLabel = null;
    }

    const dir = d.variance >= 0 ? "increased" : "decreased";
    const absRupees = Math.abs(d.variance).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const pctText = d.variancePct !== null ? ` (${d.variancePct >= 0 ? "+" : ""}${d.variancePct}% vs prior month)` : " (no prior month activity)";
    const driverText = topDriverLabel ? ` Primary driver: ${topDriverLabel}.` : "";
    items.push({
      ...d,
      topDriverLabel,
      commentary: `${d.accountCode ? `${d.accountCode} ` : ""}${d.accountName} ${dir} by ₹${absRupees}${pctText}.${driverText}`,
    });
  }

  return items;
}

/**
 * Generates close-manager Inbox attention items & proposals for unposted period drafts and due
 * fixed-asset depreciation schedules. Never auto-mutates `PeriodClosing`.
 */
export async function generateCloseProposals(
  tenantId: string,
  fiscalYear: number,
  month: number,
  requestedBy?: string,
): Promise<{
  period: string;
  draftJournalsFlagged: number;
  depreciationProposalsCreated: number;
  createdIds: string[];
}> {
  await connectDB();
  const bounds = periodBounds(fiscalYear, month);
  const createdIds: string[] = [];

  const draftJournals = await JournalEntry.find({
    tenantId,
    status: { $in: [DOCUMENT_STATUS.DRAFT, DOCUMENT_STATUS.PENDING_APPROVAL] },
    "header.date": { $gte: bounds.periodStart, $lte: bounds.periodEnd },
  })
    .select("_id header status")
    .limit(20)
    .lean<Array<{ _id: unknown; header?: { name?: string }; status?: string }>>();

  let draftJournalsFlagged = 0;
  for (const je of draftJournals) {
    const label = je.header?.name || String(je._id);
    const existing = await AiAttentionItem.exists({
      tenantId,
      dedupeKey: `close-manager:draft-je:${je._id}`,
      state: "open",
    });
    if (existing) continue;
    const item = await raiseAttention({
      tenantId,
      agentId: "close-manager",
      kind: "exception",
      severity: "critical",
      dedupeKey: `draft-je:${je._id}`,
      title: `Post or void draft journal ${label} before locking ${bounds.period}`,
      why: `Journal ${label} is still in ${je.status ?? "draft"} status within ${bounds.period}.`,
      subject: { type: "JournalEntry", id: String(je._id), label },
      assignee: { role: "finance" },
    });
    createdIds.push(String(item._id));
    draftJournalsFlagged += 1;
  }

  // Due fixed-asset depreciation schedules up to periodEnd.
  const depSchedules = await AiSchedule.find({
    tenantId,
    scheduleType: AI_SCHEDULE_TYPE.DEPRECIATION,
    periods: {
      $elemMatch: {
        status: AI_SCHEDULE_PERIOD_STATUS.PENDING,
        dueDate: { $lte: bounds.periodEnd },
      },
    },
  })
    .limit(20)
    .lean<Array<{ _id: unknown; sourceRef?: { id?: string }; periods?: Array<{ periodKey: string; dueDate: Date; amount: number; status: string }> }>>();

  let depreciationProposalsCreated = 0;
  for (const sch of depSchedules) {
    const pendingPeriods = (sch.periods ?? []).filter(
      (p) => p.status === AI_SCHEDULE_PERIOD_STATUS.PENDING && new Date(p.dueDate).getTime() <= bounds.periodEnd.getTime(),
    );
    if (pendingPeriods.length === 0) continue;
    const totalAmountMinor = Math.round(pendingPeriods.reduce((s, p) => s + Number(p.amount ?? 0), 0) * 100);
    const dedupeTag = `dep-run:${sch._id}:${bounds.period}`;
    const alreadyOpen = await AiAttentionItem.exists({
      tenantId,
      dedupeKey: { $in: [`fixed-assets-agent:${dedupeTag}`, `proposal:dep:${sch._id}:${bounds.period}`] },
      state: "open",
    });
    if (alreadyOpen) continue;

    const item = await raiseAttention({
      tenantId,
      agentId: "fixed-assets-agent",
      kind: "approval",
      severity: "warn",
      dedupeKey: dedupeTag,
      title: `Run due depreciation for period ${bounds.period} (${pendingPeriods.length} period(s))`,
      why: `Depreciation schedule ${sch._id} has ${pendingPeriods.length} pending period(s) due on or before ${bounds.periodEnd.toISOString().slice(0, 10)}.`,
      subject: { type: "AiSchedule", id: String(sch._id), label: `Depreciation ${bounds.period}` },
      amountMinor: totalAmountMinor,
      assignee: { role: "finance" },
      evidence: [{ label: `Due periods: ${pendingPeriods.map((p) => p.periodKey).join(", ")}`, ref: String(sch._id) }],
    });
    if (requestedBy) {
      await AiActionProposal.updateMany({ _id: item._id, userId: { $exists: false } }, { $set: {} }).catch(() => undefined);
    }
    createdIds.push(String(item._id));
    depreciationProposalsCreated += 1;
  }

  return {
    period: bounds.period,
    draftJournalsFlagged,
    depreciationProposalsCreated,
    createdIds,
  };
}

export async function getCloseCockpit(
  tenantId: string,
  options: { periodClosingId?: string; period?: string; refresh?: boolean } = {},
): Promise<{
  period: Record<string, unknown>;
  periods: Array<Record<string, unknown>>;
  readiness: CloseReadinessComputation;
  varianceCommentary: VarianceCommentaryItem[];
  pendingLockRequest: Record<string, unknown> | null;
  openItems: Array<Record<string, unknown>>;
}> {
  await connectDB();

  const periods = await PeriodClosing.find({ tenantId })
    .sort({ fiscalYear: -1, month: -1 })
    .lean<Array<Record<string, any>>>();

  let targetPeriod = options.periodClosingId
    ? periods.find((p) => String(p._id) === options.periodClosingId)
    : undefined;

  if (!targetPeriod && options.period) {
    const [yrStr, moStr] = options.period.split("-");
    const yr = Number(yrStr);
    const mo = Number(moStr);
    targetPeriod = periods.find((p) => p.fiscalYear === yr && p.month === mo);
  }

  if (!targetPeriod) {
    targetPeriod =
      periods.find((p) => p.status === PERIOD_CLOSING_STATUS.OPEN) ??
      periods[0];
  }

  const now = new Date();
  const fiscalYear = targetPeriod?.fiscalYear ?? now.getUTCFullYear();
  const month = targetPeriod?.month ?? now.getUTCMonth() + 1;
  const bounds = periodBounds(fiscalYear, month);

  const [readiness, varianceCommentary, openItems] = await Promise.all([
    computeAndPersistCloseReadiness(tenantId, bounds.period, bounds.periodEnd),
    buildVarianceCommentary(tenantId, fiscalYear, month),
    AiAttentionItem.find({
      tenantId,
      state: "open",
      workflowId: { $in: ["close-manager", "fixed-assets-agent", "flux-agent", "bank-matcher", "books-health"] },
    })
      .sort({ createdAt: -1 })
      .limit(30)
      .lean<Array<Record<string, unknown>>>(),
  ]);

  const pendingLockRequest = targetPeriod?._id
    ? await PlatformApprovalRequest.findOne({
        tenantId,
        docType: "finance.period_closing",
        docId: String(targetPeriod._id),
        status: "pending",
      })
        .sort({ createdAt: -1 })
        .lean<Record<string, unknown> | null>()
    : null;

  return {
    period: targetPeriod ?? {
      fiscalYear,
      month,
      name: bounds.period,
      status: PERIOD_CLOSING_STATUS.OPEN,
    },
    periods,
    readiness,
    varianceCommentary,
    pendingLockRequest,
    openItems,
  };
}

async function ensureTwoPersonClosePolicy(tenantId: string, actorId: string) {
  return PlatformApprovalPolicy.findOneAndUpdate(
    { tenantId, key: PERIOD_CLOSE_APPROVAL_POLICY_KEY },
    {
      $setOnInsert: {
        tenantId,
        key: PERIOD_CLOSE_APPROVAL_POLICY_KEY,
        name: "Two-person Period Close Lock",
        docType: "finance.period_closing",
        slaHours: 48,
        createdBy: actorId,
        levels: [
          {
            name: "Second Close Approver",
            order: 1,
            approvers: { role: "finance" },
            quorum: 1,
          },
        ],
      },
      $set: { enabled: true },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
}

/**
 * EXP-AT-011 step 1: First person initiates two-person period lock on an open `PeriodClosing`.
 * Refuses hard blockers (`409 HARD_BLOCKERS_PRESENT`) unless an admin supplies `finance.close.override`
 * + a non-empty `overrideReason`. Creates a `PlatformApprovalRequest` + Finance Inbox approval item
 * without yet changing `PeriodClosing.status` (`open` until Person B approves).
 */
export async function initiateTwoPersonPeriodLock(input: {
  tenantId: string;
  periodClosingId: string;
  actor: KernelActor;
  overrideReason?: string;
  notes?: string;
}): Promise<{
  deduped: boolean;
  request: Record<string, unknown>;
  attentionItemId?: string;
  readiness: CloseReadinessComputation;
}> {
  await connectDB();

  if (!isFinanceOperatorRole(input.actor.role)) {
    throw new PeriodLockError("FORBIDDEN", 403, "Finance or admin role is required to initiate period close lock.");
  }

  if (!mongoose.isValidObjectId(input.periodClosingId)) {
    throw new PeriodLockError("PERIOD_NOT_FOUND", 404, "Period closing record not found.");
  }

  const periodDoc = await PeriodClosing.findOne({ _id: input.periodClosingId, tenantId: input.tenantId });
  if (!periodDoc) {
    throw new PeriodLockError("PERIOD_NOT_FOUND", 404, "Period closing record not found.");
  }
  if (periodDoc.status !== PERIOD_CLOSING_STATUS.OPEN) {
    throw new PeriodLockError(
      "INVALID_STATUS",
      409,
      `Period "${periodDoc.name}" is already in "${periodDoc.status}" status.`,
    );
  }

  const bounds = periodBounds(periodDoc.fiscalYear, periodDoc.month);
  const readiness = await computeAndPersistCloseReadiness(input.tenantId, bounds.period, bounds.periodEnd);

  const hardBlockers: string[] = [];
  for (const dom of readiness.domains ?? []) {
    for (const blk of dom.blockers ?? []) {
      if (blk.severity === "hard_blocker") {
        hardBlockers.push(`${dom.domain}: ${blk.title}`);
      }
    }
  }
  const hasDraftJournalsInPeriod = await JournalEntry.exists({
    tenantId: input.tenantId,
    status: { $in: [DOCUMENT_STATUS.DRAFT, DOCUMENT_STATUS.PENDING_APPROVAL] },
    "header.date": { $gte: bounds.periodStart, $lte: bounds.periodEnd },
  });
  if (hasDraftJournalsInPeriod && !hardBlockers.some((b) => b.toLowerCase().includes("journal"))) {
    hardBlockers.push(`journals: Unposted draft/pending journals exist in ${bounds.period}`);
  }

  const trimmedOverride = input.overrideReason?.trim() ?? "";
  if (hardBlockers.length > 0) {
    if (!trimmedOverride) {
      throw new PeriodLockError(
        "HARD_BLOCKERS_PRESENT",
        409,
        `Cannot initiate period lock with ${hardBlockers.length} hard blocker(s): ${hardBlockers.slice(0, 3).join("; ")}`,
        { hardBlockers },
      );
    }
    if (!hasPermission({ role: input.actor.role }, "finance.close.override")) {
      throw new PeriodLockError(
        "FORBIDDEN",
        403,
        "Overriding hard close blockers requires finance.close.override (admin) permission.",
        { hardBlockers },
      );
    }
  }

  const existingPending = await PlatformApprovalRequest.findOne({
    tenantId: input.tenantId,
    docType: "finance.period_closing",
    docId: String(periodDoc._id),
    status: "pending",
  }).lean<Record<string, unknown> | null>();

  if (existingPending) {
    return {
      deduped: true,
      request: existingPending,
      readiness,
    };
  }

  await ensureTwoPersonClosePolicy(input.tenantId, input.actor.id);

  const created = await createApprovalRequestForPolicy({
    tenantId: input.tenantId,
    policyKey: PERIOD_CLOSE_APPROVAL_POLICY_KEY,
    requestedBy: input.actor.id,
    docType: "finance.period_closing",
    docId: String(periodDoc._id),
    subjectLabel: periodDoc.name || bounds.period,
    context: {
      period: bounds.period,
      readinessStatus: readiness.readiness.status,
      readinessScore: readiness.readiness.score,
      hardBlockerCount: hardBlockers.length,
      overrideReason: trimmedOverride || undefined,
      notes: input.notes?.trim() || undefined,
    },
  });

  if (!created.request) {
    throw new PeriodLockError("POLICY_ERROR", 500, "Failed to create two-person period lock approval request.");
  }

  periodDoc.lockApprovalRequestId = created.request._id as mongoose.Types.ObjectId;
  await periodDoc.save();

  const item = await raiseAttention({
    tenantId: input.tenantId,
    agentId: "close-manager",
    kind: "approval",
    severity: "warn",
    dedupeKey: `period-close-lock:${periodDoc._id}:${created.request._id}`,
    title: `Co-approve period close lock for ${periodDoc.name || bounds.period}`,
    why: `Two-person period lock initiated by ${input.actor.name || input.actor.id}. A second Finance approver or admin must sign off before postings lock.${trimmedOverride ? ` Override reason: ${trimmedOverride}` : ""}`,
    subject: {
      type: "PeriodClosing",
      id: String(periodDoc._id),
      label: periodDoc.name || bounds.period,
    },
    approvalRequestId: String(created.request._id),
    assignee: { role: "finance" },
    evidence: [
      { label: `Readiness score: ${readiness.readiness.score}/100 (${readiness.readiness.status})`, ref: String(periodDoc._id) },
    ],
  });

  await appendAudit({
    tenantId: input.tenantId,
    objectType: "PeriodClosing",
    objectId: periodDoc._id,
    docNumber: periodDoc.name || bounds.period,
    action: "period_close.lock_requested",
    fromState: periodDoc.status,
    toState: periodDoc.status,
    actor: { kind: "user", id: input.actor.id, ...(input.actor.name ? { name: input.actor.name } : {}) },
    after: {
      requestId: String(created.request._id),
      readinessScore: readiness.readiness.score,
      hardBlockerCount: hardBlockers.length,
      overrideReason: trimmedOverride || null,
    },
  });

  return {
    deduped: false,
    request: (created.request as any).toObject ? (created.request as any).toObject() : created.request,
    attentionItemId: String(item._id),
    readiness,
  };
}

/**
 * EXP-AT-011 step 2: Second person decides the pending two-person close lock request.
 * Strictly blocks same-person self-approval with `403 SOD_VIOLATION`.
 * When Person B approves, locks `PeriodClosing` (`lockedBy` = initiator, `coApprovedBy` = second approver)
 * atomically inside `runFinancialTransaction` alongside a tamper-evident `DocumentAudit` row.
 */
export async function decideTwoPersonPeriodLock(input: {
  tenantId: string;
  requestId: string;
  actor: KernelActor;
  decision: "approve" | "reject";
  note?: string;
  overrideReason?: string;
}): Promise<{
  decision: "approved" | "rejected";
  request: Record<string, unknown>;
  periodClosing: Record<string, unknown> | null;
}> {
  await connectDB();

  if (!isFinanceOperatorRole(input.actor.role)) {
    throw new PeriodLockError("FORBIDDEN", 403, "Finance or admin role is required to decide a period lock.");
  }
  if (!mongoose.isValidObjectId(input.requestId)) {
    throw new PeriodLockError("NOT_FOUND", 404, "Period lock approval request not found.");
  }

  const reqDoc = await PlatformApprovalRequest.findOne({
    _id: input.requestId,
    tenantId: input.tenantId,
    docType: "finance.period_closing",
  });
  if (!reqDoc) {
    throw new PeriodLockError("NOT_FOUND", 404, "Period lock approval request not found.");
  }
  if (reqDoc.status !== "pending") {
    throw new PeriodLockError("ALREADY_DECIDED", 409, `Approval request is already "${reqDoc.status}".`);
  }

  // Strict maker-checker SoD: the person who initiated close lock can NEVER co-approve it.
  if (input.decision === "approve" && String(reqDoc.requestedBy) === String(input.actor.id)) {
    throw new PeriodLockError(
      "SOD_VIOLATION",
      403,
      "Maker-checker SoD violation: the user who initiated period close lock cannot co-approve it.",
    );
  }

  const periodDoc = reqDoc.docId && mongoose.isValidObjectId(reqDoc.docId)
    ? await PeriodClosing.findOne({ _id: reqDoc.docId, tenantId: input.tenantId })
    : null;
  if (!periodDoc) {
    throw new PeriodLockError("PERIOD_NOT_FOUND", 404, "Target PeriodClosing document no longer exists.");
  }
  if (input.decision === "approve" && periodDoc.status !== PERIOD_CLOSING_STATUS.OPEN) {
    throw new PeriodLockError("INVALID_STATUS", 409, `Period "${periodDoc.name}" is no longer open.`);
  }

  const bounds = periodBounds(periodDoc.fiscalYear, periodDoc.month);
  let overrideNote = input.overrideReason?.trim() || (reqDoc.contextSnapshot?.overrideReason ? String(reqDoc.contextSnapshot.overrideReason) : "");
  if (input.decision === "approve") {
    const readiness = await computeAndPersistCloseReadiness(input.tenantId, bounds.period, bounds.periodEnd);
    const hasDraftJournals = await JournalEntry.exists({
      tenantId: input.tenantId,
      status: { $in: [DOCUMENT_STATUS.DRAFT, DOCUMENT_STATUS.PENDING_APPROVAL] },
      "header.date": { $gte: bounds.periodStart, $lte: bounds.periodEnd },
    });
    const hardCount = (readiness.readiness.hardBlockers ?? 0) + (hasDraftJournals ? 1 : 0);
    if (hardCount > 0) {
      if (!overrideNote || !hasPermission({ role: input.actor.role }, "finance.close.override")) {
        throw new PeriodLockError(
          "HARD_BLOCKERS_PRESENT",
          409,
          "Cannot lock period while hard close blockers exist without admin override.",
        );
      }
    }
  }

  // Ensure dynamic non-requester Finance/Admin users in test/live sessions are authorized on the request before decideApprovalRequest runs.
  if (!reqDoc.approverIds.includes(input.actor.id)) {
    reqDoc.approverIds.push(input.actor.id);
    await reqDoc.save();
  }

  const out = await runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    const decided = await decideApprovalRequest({
      tenantId: input.tenantId,
      requestId: String(reqDoc._id),
      userId: input.actor.id,
      userRole: input.actor.role ?? "finance",
      decision: input.decision === "approve" ? "approved" : "rejected",
      note: input.note,
      session: session ?? undefined,
    });

    const now = new Date();
    let updatedPeriod: Record<string, unknown> | null = periodDoc.toObject() as unknown as Record<string, unknown>;
    const reqPlain = ((decided.request as any)?.toObject ? (decided.request as any).toObject() : decided.request) as Record<string, unknown>;

    if (decided.request.status === "approved") {
      const initiatorId = mongoose.isValidObjectId(reqDoc.requestedBy)
        ? new mongoose.Types.ObjectId(reqDoc.requestedBy)
        : undefined;
      const coApproverId = mongoose.isValidObjectId(input.actor.id)
        ? new mongoose.Types.ObjectId(input.actor.id)
        : undefined;

      const updated = await PeriodClosing.findOneAndUpdate(
        { _id: periodDoc._id, tenantId: input.tenantId, status: PERIOD_CLOSING_STATUS.OPEN },
        {
          $set: {
            status: PERIOD_CLOSING_STATUS.LOCKED,
            lockedAt: now,
            ...(initiatorId ? { lockedBy: initiatorId } : {}),
            ...(coApproverId ? { coApprovedBy: coApproverId } : {}),
            coApprovedAt: now,
            lockApprovalRequestId: reqDoc._id,
            ...(overrideNote || input.note
              ? { notes: [overrideNote ? `Override: ${overrideNote}` : "", input.note ?? ""].filter(Boolean).join(" | ") }
              : {}),
          },
        },
        { new: true, session },
      ).lean<Record<string, unknown> | null>();

      if (!updated) {
        throw new PeriodLockError("INVALID_STATUS", 409, "Period was already transitioned concurrently.");
      }
      updatedPeriod = updated;

      await appendAudit({
        tenantId: input.tenantId,
        objectType: "PeriodClosing",
        objectId: periodDoc._id,
        docNumber: periodDoc.name || bounds.period,
        action: "period_close.two_person_locked",
        fromState: PERIOD_CLOSING_STATUS.OPEN,
        toState: PERIOD_CLOSING_STATUS.LOCKED,
        actor: { kind: "user", id: input.actor.id, ...(input.actor.name ? { name: input.actor.name } : {}) },
        after: {
          requestId: String(reqDoc._id),
          firstApproverId: String(reqDoc.requestedBy),
          secondApproverId: String(input.actor.id),
          overrideReason: overrideNote || null,
          note: input.note ?? null,
        },
        session,
      });
    } else {
      await appendAudit({
        tenantId: input.tenantId,
        objectType: "PeriodClosing",
        objectId: periodDoc._id,
        docNumber: periodDoc.name || bounds.period,
        action: "period_close.lock_rejected",
        fromState: PERIOD_CLOSING_STATUS.OPEN,
        toState: PERIOD_CLOSING_STATUS.OPEN,
        actor: { kind: "user", id: input.actor.id, ...(input.actor.name ? { name: input.actor.name } : {}) },
        after: {
          requestId: String(reqDoc._id),
          rejectedBy: String(input.actor.id),
          note: input.note ?? null,
        },
        session,
      });
    }

    await AiAttentionItem.updateMany(
      { tenantId: input.tenantId, approvalRequestId: reqDoc._id, state: "open" },
      { $set: { state: "done", status: AI_ATTENTION_STATUS.RESOLVED, resolvedAt: now } },
      session ? { session } : {},
    );

    return {
      decision: (decided.request.status === "approved" ? "approved" : "rejected") as "approved" | "rejected",
      request: reqPlain,
      periodClosing: updatedPeriod,
    };
  });

  await trackEvent("finance.period_close.decided", {
    tenantId: input.tenantId,
    periodClosingId: String(periodDoc._id),
    decision: out.decision,
  }).catch(() => undefined);

  return out;
}

