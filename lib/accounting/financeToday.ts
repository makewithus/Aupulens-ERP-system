/**
 * COA-10 (PRD §67.6) + PRA-09 (PRD §70.8 Today integration):
 * Finance's landing, "Today", combining books items waiting for human action
 * with proactive agent close run state, active kill switches, visible findings,
 * and upcoming statutory deadlines.
 */
import JournalEntry from "@/models/finance/JournalEntry";
import CloseRun from "@/models/ai/CloseRun";
import AiAnomaly from "@/models/ai/AiAnomaly";
import KillSwitch from "@/models/ai/KillSwitch";
import ComplianceCalendarEntry from "@/models/ai/ComplianceCalendarEntry";
import { getAccountBalances } from "@/lib/accounting/accountBalances";
import { PLATFORM_KILL_TENANT } from "@/lib/agents/proactive/killSwitches";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";

const toMinor = (v: unknown) => Math.round(Number(v ?? 0) * 100);

export async function financeToday(tenantId: string) {
  const draft = { tenantId, status: { $ne: DOCUMENT_STATUS.POSTED }, voucherStatus: { $nin: ["cancelled", "rejected"] } };
  const awaiting = { ...draft, approvalRequired: true, "approvalDetails.approvedAt": { $exists: false } };
  const flagged = { ...draft, ruleFlags: { $elemMatch: { clearedBy: { $exists: false } } } };

  const weekAhead = new Date(Date.now() + 7 * 86_400_000);
  const [
    approvalCount,
    approvalItems,
    reviewCount,
    draftCount,
    balances,
    latestCloseRun,
    openFindings,
    activeKillSwitches,
    upcomingCompliance,
  ] = await Promise.all([
    JournalEntry.countDocuments(awaiting),
    JournalEntry.find(awaiting, "header.name header.date header.ref lineIds.debit createdBy").sort({ createdAt: -1 }).limit(10).lean<any[]>(),
    JournalEntry.countDocuments(flagged),
    JournalEntry.countDocuments(draft),
    getAccountBalances(tenantId, { allTime: true, hideZero: true }),
    CloseRun.findOne({ tenantId }).sort({ period: -1 }).select("period status isYearEnd blockers readyForReviewAt").lean<any>(),
    AiAnomaly.find({ tenantId, status: "open", silent: false })
      .sort({ createdAt: -1 })
      .limit(10)
      .select("detectorId severity observed deviation createdAt")
      .lean<any[]>(),
    KillSwitch.find({
      $or: [
        { tenantId, active: true },
        { tenantId: PLATFORM_KILL_TENANT, scope: "platform", active: true },
      ],
    })
      .select("scope targetKey reason automaticTrip trippedAt")
      .lean<any[]>(),
    ComplianceCalendarEntry.find({
      tenantId,
      status: { $nin: ["ready", "filed"] },
      dueDate: { $lte: weekAhead },
    })
      .sort({ dueDate: 1 })
      .limit(6)
      .select("obligationKey returnType periodKey dueDate status")
      .lean<any[]>(),
  ]);

  const toClear = balances.accounts
    .filter((a) => (a.accountClass === "suspense" || a.accountClass === "opening_difference") && a.closingMinor !== 0)
    .map((a) => ({ accountId: a.id, code: a.code, name: a.name, closingMinor: a.closingMinor }));

  return {
    approvals: {
      count: approvalCount,
      items: approvalItems.map((j) => ({
        journalId: String(j._id),
        name: j.header?.name,
        date: j.header?.date ?? null,
        ref: j.header?.ref ?? null,
        amountMinor: (j.lineIds ?? []).reduce((s: number, l: any) => s + toMinor(l.debit), 0),
      })),
    },
    reviewCount,
    draftCount,
    toClear,
    proactive: {
      closeRun: latestCloseRun
        ? {
            id: String(latestCloseRun._id),
            period: latestCloseRun.period,
            status: latestCloseRun.status,
            isYearEnd: Boolean(latestCloseRun.isYearEnd),
            blockerCount: Array.isArray(latestCloseRun.blockers) ? latestCloseRun.blockers.length : 0,
            readyForReviewAt: latestCloseRun.readyForReviewAt ?? null,
          }
        : null,
      openFindingsCount: openFindings.length,
      openFindings: openFindings.map((f) => ({
        id: String(f._id),
        detectorId: f.detectorId,
        severity: f.severity,
        observed: f.observed,
        deviation: f.deviation,
        createdAt: f.createdAt,
      })),
      killSwitches: activeKillSwitches.map((k) => ({
        id: String(k._id),
        scope: k.scope,
        targetKey: k.targetKey,
        reason: k.reason,
        automaticTrip: Boolean(k.automaticTrip),
        trippedAt: k.trippedAt,
      })),
      upcomingCompliance: upcomingCompliance.map((c) => ({
        id: String(c._id),
        obligationKey: c.obligationKey,
        returnType: c.returnType,
        periodKey: c.periodKey,
        dueDate: c.dueDate,
        status: c.status,
      })),
    },
  };
}
