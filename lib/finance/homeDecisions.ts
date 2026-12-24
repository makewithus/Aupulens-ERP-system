import { getAgent } from "@/lib/agents/registry";
import { humanizeCloseDetail, humanizeCloseTitle } from "@/lib/finance/formatCloseText";
import type { DigestNeedItem } from "@/lib/agents/digest";

/** Finance home's one ranked decision list (SCR-01): agent proposals, exceptions and journals waiting for approval. */
export interface HomeDecision {
  id: string;
  source: string;
  what: string;
  why: string;
  amountMinor?: number;
  confidence?: number;
  severity: string;
  due?: string;
  proposal?: DigestNeedItem["proposal"];
  /** Safe to approve from the row; everything else opens for review first. */
  canApprove: boolean;
  href: string;
}

type ApprovalJournal = { journalId: string; name?: string; ref?: string | null; amountMinor: number };

/** The digest reads at most this many items, so a full page means "at least". */
const DIGEST_CAP = 200;
const CONFIDENT = 0.85;

/** Internal rule and decision codes stay out of the screen. Real document numbers such as INV-0001 are kept. */
export function withoutCodes(text: string, healthCheck = false): string {
  const out = text.replace(/\s*\((?:D\d+[a-z]?\b|§)[^)]*\)/g, "");
  return healthCheck ? out.replace(/\s*\(INV-[^)]*\)/g, "").replace(/\bINV-(?:\d{1,2}|GL)\b:?\s*/g, "") : out;
}

export function rankDecisions(needsYou: DigestNeedItem[], approvals: ApprovalJournal[]): HomeDecision[] {
  const listed = new Set(needsYou.map((i) => i.subject?.id).filter(Boolean));
  const rows: HomeDecision[] = needsYou.map((i) => {
    const health = i.workflowId.startsWith("books-health") || i.proposal?.agentId === "books-health";
    const p = i.proposal;
    return {
      id: i.attentionItemId,
      source: getAgent(p?.agentId ?? i.workflowId)?.label ?? "Books check",
      what: withoutCodes(humanizeCloseTitle(i.what), health),
      why: withoutCodes(humanizeCloseDetail(i.why), health),
      amountMinor: i.amountMinor,
      confidence: p?.confidence,
      severity: i.severity,
      due: i.due,
      proposal: p,
      canApprove: p?.status === "proposed" && p.actionType !== "message_draft" && (p.confidence ?? 0) >= CONFIDENT && i.severity === "info" && !p.lastError,
      href: "/inbox",
    };
  });
  for (const j of approvals) {
    if (listed.has(j.journalId)) continue;
    rows.push({ id: j.journalId, source: "Journal", what: j.ref || j.name || "Journal", why: "Waiting for a second person to approve", amountMinor: j.amountMinor, severity: "info", canApprove: false, href: "/finance/accounting/vouchers" });
  }
  // Highest amount first, then the earliest due date.
  return rows.sort((a, b) => (b.amountMinor ?? 0) - (a.amountMinor ?? 0) || (a.due ?? "9").localeCompare(b.due ?? "9"));
}

/** How many decisions wait in all; `approvalCount` counts journals beyond the ones listed. */
export function decisionTotal(rows: HomeDecision[], approvals: ApprovalJournal[], approvalCount: number): number {
  return rows.length + Math.max(0, approvalCount - approvals.length);
}

export function homeHeadline(need: number, done: number): string {
  const n = (v: number) => (v >= DIGEST_CAP ? `${v}+` : String(v));
  const first = need === 0 ? "Nothing needs you." : need === 1 ? "1 thing needs you." : `${n(need)} things need you.`;
  return done === 0 ? first : `${first} Agents handled ${n(done)} on their own.`;
}
