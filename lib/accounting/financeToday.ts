/**
 * COA-10 (PRD §67.6): Finance's landing, "Today". Until the §61 work queue (Stage 6) it lists what is waiting in the
 * books: adjustments and journals awaiting approval, journals held by review flags, other drafts, and Suspense /
 * opening-difference balances to clear before the year-end close. Reads only; tenant-scoped.
 */
import JournalEntry from "@/models/finance/JournalEntry";
import { getAccountBalances } from "@/lib/accounting/accountBalances";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";

const toMinor = (v: unknown) => Math.round(Number(v ?? 0) * 100);

export async function financeToday(tenantId: string) {
  const draft = { tenantId, status: { $ne: DOCUMENT_STATUS.POSTED }, voucherStatus: { $nin: ["cancelled", "rejected"] } };
  const awaiting = { ...draft, approvalRequired: true, "approvalDetails.approvedAt": { $exists: false } };
  const flagged = { ...draft, ruleFlags: { $elemMatch: { clearedBy: { $exists: false } } } };
  const [approvalCount, approvalItems, reviewCount, draftCount, balances] = await Promise.all([
    JournalEntry.countDocuments(awaiting),
    JournalEntry.find(awaiting, "header.name header.date header.ref lineIds.debit createdBy").sort({ createdAt: -1 }).limit(10).lean<any[]>(),
    JournalEntry.countDocuments(flagged),
    JournalEntry.countDocuments(draft),
    getAccountBalances(tenantId, { allTime: true, hideZero: true }),
  ]);
  const toClear = balances.accounts
    .filter((a) => (a.accountClass === "suspense" || a.accountClass === "opening_difference") && a.closingMinor !== 0)
    .map((a) => ({ accountId: a.id, code: a.code, name: a.name, closingMinor: a.closingMinor }));
  return {
    approvals: {
      count: approvalCount,
      items: approvalItems.map((j) => ({
        journalId: String(j._id), name: j.header?.name, date: j.header?.date ?? null, ref: j.header?.ref ?? null,
        amountMinor: (j.lineIds ?? []).reduce((s: number, l: any) => s + toMinor(l.debit), 0),
      })),
    },
    reviewCount,
    draftCount,
    toClear,
  };
}
