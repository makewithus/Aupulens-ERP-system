/**
 * JRN-03: "Reverse on". The day is stored on the journal; its reversal posts on that day through `reverseJournal`, with
 * the usual period and year locks. A reversal that cannot post stays planned and shows in the list as overdue.
 */
import mongoose from "mongoose";
import JournalEntry from "@/models/finance/JournalEntry";
import { DOCUMENT_STATUS, TRANSACTION_LOCK_MODULE, VOUCHER_STATUS } from "@/lib/constants/statuses";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { assertTransactionNotLocked } from "@/lib/accounting/transactionLock";
import { reverseJournal } from "@/lib/accounting/posting";
import { businessDate } from "@/lib/accounting/reportDate";

/** A business day as the journal screens store it. */
export const dayToDate = (day: string) => new Date(`${day}T00:00:00.000Z`);

/** Posted journals whose reversal is planned and not made yet. */
export const plannedReversalFilter = () => ({ status: DOCUMENT_STATUS.POSTED, isReversed: { $ne: true }, reverseOn: { $type: "string" as const } });

/** JRN-04: the same rows `journalNeeds` (lib/finance/journalForm.ts) gives a reason for. */
export function needsActionFilter(now = new Date()) {
  return {
    $or: [
      { status: { $nin: [DOCUMENT_STATUS.POSTED, DOCUMENT_STATUS.CANCELLED] }, voucherStatus: { $nin: [VOUCHER_STATUS.POSTED, VOUCHER_STATUS.CANCELLED] } },
      { ...plannedReversalFilter(), reverseOn: { $type: "string" as const, $lte: businessDate(now) } },
    ],
  };
}

/** Plans (or, with null, cancels) the reversal of a posted journal. The day is already checked by the caller. */
export async function planReversal(tenantId: string, id: unknown, day: string | null, userId?: string) {
  const chatter = {
    ...(userId && mongoose.isValidObjectId(userId) ? { authorId: new mongoose.Types.ObjectId(userId) } : {}),
    body: day ? `Reversal planned for ${day}` : "Planned reversal cancelled",
    createdAt: new Date(),
  };
  const res = await JournalEntry.updateOne(
    { _id: id, tenantId, status: DOCUMENT_STATUS.POSTED, isReversed: { $ne: true } },
    { ...(day ? { $set: { reverseOn: day } } : { $unset: { reverseOn: 1 } }), $push: { chatter } },
  );
  if (res.matchedCount !== 1) throw new Error("This journal entry is not posted, or has already been reversed.");
}

async function postPlannedReversal(tenantId: string, id: unknown, day: string) {
  await assertTransactionNotLocked(tenantId, TRANSACTION_LOCK_MODULE.ACCOUNTANT, dayToDate(day));
  return runFinancialTransaction(async (tx) => {
    // Read again inside the transaction: the plan may have been cancelled or changed since.
    const journal = await JournalEntry.findOne({ _id: id, tenantId, ...plannedReversalFilter() }, "header createdBy reverseOn", { session: tx?.session ?? null }).lean<any>();
    if (!journal || journal.reverseOn !== day) return null;
    const createdBy = journal.createdBy ? String(journal.createdBy) : undefined;
    return reverseJournal(tenantId, id, {
      date: dayToDate(day),
      ref: `REV-${journal.header.name}`,
      createdBy,
      chatterEntry: { authorId: createdBy, body: `Reversed on its planned date by REV-${journal.header.name}`, createdAt: new Date() },
    }, tx);
  });
}

/** Right after posting: a reversal whose day has already come is made now. The journal stays posted if that fails. */
export async function reverseIfDue(tenantId: string, entry: any) {
  if (entry?.status !== DOCUMENT_STATUS.POSTED || !entry.reverseOn || entry.reverseOn > businessDate(new Date())) return entry;
  try {
    await postPlannedReversal(tenantId, entry._id, entry.reverseOn);
    return (await JournalEntry.findOne({ _id: entry._id, tenantId }).lean()) ?? entry;
  } catch (error) {
    const plain = typeof entry.toObject === "function" ? entry.toObject() : entry;
    return { ...plain, reversalProblem: error instanceof Error ? error.message : String(error) };
  }
}

/** Scheduler job `journal-reversals`: every workspace's reversals that are due. One failure never stops the rest. */
export async function runDueReversals(now = new Date()) {
  const due = await JournalEntry.find({ ...plannedReversalFilter(), reverseOn: { $type: "string", $lte: businessDate(now) } }, "tenantId reverseOn")
    .sort({ reverseOn: 1 }).lean<Array<{ _id: unknown; tenantId: string; reverseOn: string }>>();
  let reversed = 0;
  const overdue: string[] = [];
  for (const j of due) {
    try {
      if (await postPlannedReversal(j.tenantId, j._id, j.reverseOn)) reversed++;
    } catch (error) {
      overdue.push(`${String(j._id)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { due: due.length, reversed, overdue: overdue.length, problems: overdue.slice(0, 20) };
}
