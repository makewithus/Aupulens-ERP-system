import mongoose from "mongoose";
import connectDB from "@/lib/db";
import DocumentAudit from "@/models/shared/DocumentAudit";
import AiActionProposal from "@/models/ai/AiActionProposal";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import Organization from "@/models/admin/Organization";
import User from "@/models/auth/User";
import { getAgent } from "@/lib/agents/registry";
import { UNDO_WINDOW_MS } from "@/lib/agents/checkpoint";
import { AI_ATTENTION_STATUS } from "@/lib/constants/statuses";
import { getEmailService } from "@/lib/email/sendEmail";
import { trackEvent } from "@/lib/platform/telemetry";

export interface DigestDoneEntry {
  auditId: string;
  docType: string;
  docId: string;
  docNumber?: string;
  agentId: string;
  agentLabel: string;
  amountMinor?: number;
  undone: boolean;
  canUndo: boolean;
  createdAt: string;
}

export interface DigestNeedItem {
  attentionItemId: string;
  proposalId?: string;
  workflowId: string;
  kind: string;
  severity: string;
  what: string;
  why: string;
  amountMinor?: number;
  due?: string;
  createdAt?: string;
  subject?: { type: string; id: string; label: string };
  proposal?: {
    _id: string;
    agentId?: string;
    actionType: string;
    status: string;
    params: Record<string, unknown>;
    preview: Record<string, unknown>;
    confidence?: number;
    lastError?: string;
  };
}

export interface FinanceDigestSummary {
  tenantId: string;
  windowStart: string;
  windowEnd: string;
  headline: string;
  doneCount: number;
  needYouCount: number;
  doneWithoutYou: DigestDoneEntry[];
  needsYou: DigestNeedItem[];
  telemetry: {
    sampleCount: number;
    medianReviewSeconds: number | null;
    avgEdits: number | null;
    targetSeconds: number;
  };
}

function computeMedian(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * S6-EXP-04 & S6-EXP-06: builds the ranked morning brief / activity digest for Finance.
 * Open proposals and exceptions are sorted by money at risk DESC then due date ASC.
 */
export async function buildFinanceDigest(
  tenantId: string,
  options: { minAmountMinor?: number; since?: Date; until?: Date } = {},
): Promise<FinanceDigestSummary> {
  await connectDB();
  const windowEnd = options.until ?? new Date();
  const windowStart = options.since ?? new Date(windowEnd.getTime() - 24 * 3600_000);
  const minAmountMinor = options.minAmountMinor ?? 0;

  const [auditRows, openItems, reviewStats] = await Promise.all([
    DocumentAudit.find({
      tenantId,
      "agent.agentId": { $exists: true },
      "agent.autonomous": true,
      createdAt: { $gte: windowStart, $lte: windowEnd },
    })
      .sort({ createdAt: -1 })
      .limit(200)
      .lean<Array<Record<string, any>>>(),
    AiAttentionItem.find({
      tenantId,
      status: AI_ATTENTION_STATUS.OPEN,
      $or: [{ state: { $in: ["open", null] } }, { state: "snoozed", snoozedUntil: { $lte: windowEnd } }],
      module: { $in: ["finance", "procurement", null] },
    })
      .limit(200)
      .lean<Array<Record<string, any>>>(),
    AiActionProposal.find({
      tenantId,
      module: { $in: ["finance", "procurement"] },
      humanReviewMs: { $exists: true, $gte: 0 },
    })
      .sort({ decidedAt: -1 })
      .limit(200)
      .select("humanReviewMs editCount")
      .lean<Array<{ humanReviewMs?: number; editCount?: number }>>(),
  ]);

  const undoneIds = new Set(
    (
      await DocumentAudit.find({ tenantId, undoOf: { $in: auditRows.map((r) => r._id) } })
        .select("undoOf")
        .lean<Array<{ undoOf: unknown }>>()
    ).map((u) => String(u.undoOf)),
  );

  const doneWithoutYou: DigestDoneEntry[] = auditRows.map((r) => {
    const agId = String(r.agent?.agentId ?? "agent");
    const agent = getAgent(agId);
    const idStr = String(r._id);
    const undone = undoneIds.has(idStr);
    const withinWindow = Date.now() - new Date(r.createdAt).getTime() <= UNDO_WINDOW_MS;
    return {
      auditId: idStr,
      docType: String(r.docType),
      docId: String(r.docId),
      docNumber: r.docNumber,
      agentId: agId,
      agentLabel: agent?.label ?? agId,
      amountMinor: typeof r.agent?.amountMinor === "number" ? r.agent.amountMinor : undefined,
      undone,
      canUndo: Boolean(r.agent?.undo && !undone && withinWindow),
      createdAt: new Date(r.createdAt).toISOString(),
    };
  });

  const propIds = openItems.map((i) => i.proposalId).filter((id): id is mongoose.Types.ObjectId => Boolean(id));
  const propMap = new Map<string, Record<string, any>>();
  if (propIds.length > 0) {
    const props = await AiActionProposal.find({ _id: { $in: propIds }, tenantId }).lean<Array<Record<string, any>>>();
    for (const p of props) propMap.set(String(p._id), p);
  }

  const filteredItems = openItems.filter((item) => {
    if (minAmountMinor <= 0) return true;
    const amt = typeof item.amountMinor === "number" ? item.amountMinor : 0;
    return amt >= minAmountMinor;
  });

  // Strict priority ranking: highest money at risk first, then earliest due date, then newest.
  filteredItems.sort((a, b) => {
    const amtDiff = (b.amountMinor ?? 0) - (a.amountMinor ?? 0);
    if (amtDiff !== 0) return amtDiff;
    const dueA = a.due ? new Date(a.due).getTime() : Number.MAX_SAFE_INTEGER;
    const dueB = b.due ? new Date(b.due).getTime() : Number.MAX_SAFE_INTEGER;
    if (dueA !== dueB) return dueA - dueB;
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });

  const needsYou: DigestNeedItem[] = filteredItems.map((i) => {
    const prop = i.proposalId ? propMap.get(String(i.proposalId)) : undefined;
    return {
      attentionItemId: String(i._id),
      ...(i.proposalId ? { proposalId: String(i.proposalId) } : {}),
      workflowId: String(i.workflowId),
      kind: String(i.kind ?? "exception"),
      severity: String(i.severity ?? "info"),
      what: String(i.what),
      why: String(i.why),
      ...(typeof i.amountMinor === "number" ? { amountMinor: i.amountMinor } : {}),
      ...(i.due ? { due: new Date(i.due).toISOString() } : {}),
      ...(i.createdAt ? { createdAt: new Date(i.createdAt).toISOString() } : {}),
      ...(i.subject ? { subject: i.subject } : {}),
      ...(prop
        ? {
            proposal: {
              _id: String(prop._id),
              agentId: prop.agentId,
              actionType: prop.actionType,
              status: prop.status,
              params: prop.params ?? {},
              preview: prop.preview ?? {},
              confidence: prop.confidence,
              lastError: prop.lastError,
            },
          }
        : {}),
    };
  });

  const reviewSecs = reviewStats
    .map((r) => (typeof r.humanReviewMs === "number" ? r.humanReviewMs / 1000 : null))
    .filter((v): v is number => v !== null);
  const editsList = reviewStats
    .map((r) => (typeof r.editCount === "number" ? r.editCount : null))
    .filter((v): v is number => v !== null);

  const medianSec = computeMedian(reviewSecs);
  const avgEdits = editsList.length > 0 ? Number((editsList.reduce((a, b) => a + b, 0) / editsList.length).toFixed(2)) : null;

  return {
    tenantId,
    windowStart: windowStart.toISOString(),
    windowEnd: windowEnd.toISOString(),
    headline: `${doneWithoutYou.length} things done without you. ${needsYou.length} need you.`,
    doneCount: doneWithoutYou.length,
    needYouCount: needsYou.length,
    doneWithoutYou,
    needsYou,
    telemetry: {
      sampleCount: reviewStats.length,
      medianReviewSeconds: medianSec !== null ? Number(medianSec.toFixed(1)) : null,
      avgEdits,
      targetSeconds: 10,
    },
  };
}

export function formatDigestEmail(digest: FinanceDigestSummary, orgName: string): { subject: string; body: string; html: string } {
  const inr = (minor?: number) =>
    typeof minor === "number" ? `₹${(minor / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "—";
  const subject = `[${orgName}] Finance Daily Digest: ${digest.headline}`;
  const topNeeds = digest.needsYou.slice(0, 10);
  const lines = [
    digest.headline,
    "",
    topNeeds.length > 0 ? "Needs your attention (ranked by value at risk):" : "No pending items need your attention.",
    ...topNeeds.map((item, idx) => `${idx + 1}. ${item.what} (${inr(item.amountMinor)}) — ${item.why}`),
  ];
  const htmlItems = topNeeds
    .map((i) => `<li><strong>${i.what}</strong> (${inr(i.amountMinor)}) — ${i.why}</li>`)
    .join("");
  const html = `<p><strong>${digest.headline}</strong></p>${topNeeds.length > 0 ? `<ol>${htmlItems}</ol>` : "<p>No pending items require action.</p>"}`;
  return { subject, body: lines.join("\n"), html };
}

/**
 * Scheduled job `daily-finance-digest` (S6-EXP-04): sends daily email digests only when SMTP
 * credentials are explicitly configured (or when a test injects `sendFn`), never hitting external
 * test accounts in unconfigured or test environments.
 */
export async function sendDailyFinanceDigest(
  options: {
    tenantIds?: string[];
    minAmountMinor?: number;
    dryRun?: boolean;
    sendFn?: (msg: { to: string; subject: string; body: string; html: string }) => Promise<{ success: boolean }>;
  } = {},
) {
  await connectDB();
  const hasRealSmtp = Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
  const canSend = !options.dryRun && (Boolean(options.sendFn) || (process.env.NODE_ENV !== "test" && hasRealSmtp));

  const orgs = options.tenantIds?.length
    ? await Organization.find({ subdomain: { $in: options.tenantIds }, isActive: true }).select("name subdomain").lean<Array<{ name: string; subdomain: string }>>()
    : await Organization.find({ isActive: true }).select("name subdomain").lean<Array<{ name: string; subdomain: string }>>();

  let digestsBuilt = 0;
  let emailsSent = 0;
  for (const org of orgs) {
    const digest = await buildFinanceDigest(org.subdomain, { minAmountMinor: options.minAmountMinor });
    digestsBuilt += 1;
    await trackEvent("FinanceDailyDigest", {
      tenantId: org.subdomain,
      doneCount: digest.doneCount,
      needYouCount: digest.needYouCount,
    });
    if (!canSend || (digest.doneCount === 0 && digest.needYouCount === 0)) continue;

    const recipients = await User.find({
      tenantId: org.subdomain,
      role: { $in: ["admin", "finance"] },
      isActive: { $ne: false },
    })
      .select("email")
      .lean<Array<{ email?: string }>>();

    const emailPayload = formatDigestEmail(digest, org.name);
    const sender = options.sendFn ?? ((m: { to: string; subject: string; body: string; html: string }) => getEmailService().send(m));
    for (const r of recipients) {
      if (!r.email) continue;
      const res = await sender({ to: r.email, ...emailPayload });
      if (res.success) emailsSent += 1;
    }
  }

  return { digestsBuilt, emailsSent, smtpEnabled: canSend };
}

