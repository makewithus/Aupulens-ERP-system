/**
 * JRN-09: the entries of a prepaid or depreciation schedule. A period posts once: it is claimed, its journal written and
 * the two linked in one transaction, so a second run finds nothing to claim and a refused posting leaves it pending.
 */
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import AiSchedule, { AI_SCHEDULE_PERIOD_STATUS, AI_SCHEDULE_STATUS, AI_SCHEDULE_TYPE, type IAiSchedule } from "@/models/ai/AiSchedule";
import Asset from "@/models/finance/Asset";
import { depreciationEntryName, depreciationRefusal, depreciationSource } from "@/lib/accounting/assetDepreciation";
import { FinancialTransactionError, runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { createJournalEntry, isAwaitingReview, type JournalPostingInput } from "@/lib/accounting/posting";
import { assertTransactionNotLocked } from "@/lib/accounting/transactionLock";
import { DOCUMENT_STATUS, TRANSACTION_LOCK_MODULE, VOUCHER_STATUS, VOUCHER_TYPE } from "@/lib/constants/statuses";

export class PeriodAlreadyPostedError extends FinancialTransactionError {
  constructor(scheduleId: string, periodKey: string) {
    super(`Period ${periodKey} of schedule ${scheduleId} is already posted (or does not exist).`, 409);
    this.name = "PeriodAlreadyPostedError";
  }
}

/** Schedules that post on their own once a person has approved them. Accrual reversals use "Reverse on"; revenue stays with a person. */
export const SELF_POSTING_SCHEDULES: string[] = [AI_SCHEDULE_TYPE.PREPAID, AI_SCHEDULE_TYPE.DEPRECIATION];

const originOf = (type: string) =>
  /revenue/i.test(type) ? "revenue_recognition" : /depreciation/i.test(type) ? "depreciation" : /prepaid|accrual/i.test(type) ? "period_close" : "manual";

export async function postSchedulePeriod(input: {
  tenantId: string;
  schedule: Pick<IAiSchedule, "scheduleType" | "sourceRef"> & { _id: unknown };
  periodKey: string;
  journal: Pick<JournalPostingInput, "header" | "lineIds" | "voucherType" | "createdBy">;
  isAgent?: boolean;
}) {
  const { tenantId, schedule, periodKey, journal } = input;
  const date = new Date(journal.header.date as Date);
  await assertTransactionNotLocked(tenantId, TRANSACTION_LOCK_MODULE.ACCOUNTANT, date);

  return runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    const claimed = await AiSchedule.findOneAndUpdate(
      {
        _id: schedule._id, tenantId, status: AI_SCHEDULE_STATUS.APPROVED,
        // "drafted" without a journal is a period whose earlier posting failed half-way.
        periods: { $elemMatch: { periodKey, $or: [{ status: AI_SCHEDULE_PERIOD_STATUS.PENDING }, { status: AI_SCHEDULE_PERIOD_STATUS.DRAFTED, journalEntryId: null }] } },
      },
      { $set: { "periods.$.status": AI_SCHEDULE_PERIOD_STATUS.DRAFTED } },
      { new: true, session },
    );
    if (!claimed) throw new PeriodAlreadyPostedError(String(schedule._id), periodKey);

    const asset = schedule.scheduleType === AI_SCHEDULE_TYPE.DEPRECIATION && schedule.sourceRef?.model === "Asset"
      ? await Asset.findOne({ _id: schedule.sourceRef.id, tenantId }).lean()
      : null;
    // The name is taken before the refusal check, as on the Fixed assets screen: whichever of the two posts first is seen by the other.
    const name = asset ? await depreciationEntryName(tenantId, asset, date) : undefined;
    const refusal = asset ? await depreciationRefusal(tenantId, asset, date) : null;
    if (refusal) throw new FinancialTransactionError(refusal.body.error, refusal.status);

    const entry = await createJournalEntry({
      tenantId,
      ...journal,
      header: { ...journal.header, ...(name ? { name } : {}) },
      status: DOCUMENT_STATUS.POSTED,
      voucherStatus: VOUCHER_STATUS.POSTED,
      source: asset ? depreciationSource(asset) : { eventType: "schedule.period", module: "finance", docId: String(schedule._id), docNumber: `${schedule.scheduleType} ${periodKey}` },
      origin: originOf(String(schedule.scheduleType)),
    } as JournalPostingInput, tx, { emitEvent: false, strictDraft: true, reviewSoftFlags: true, isAgent: input.isAgent });

    const period = claimed.periods.find((p) => p.periodKey === periodKey)!;
    period.journalEntryId = entry._id as mongoose.Types.ObjectId;
    const heldForReview = isAwaitingReview(entry);
    if (!heldForReview) {
      period.status = AI_SCHEDULE_PERIOD_STATUS.POSTED;
      claimed.recognisedToDate = Math.round((claimed.recognisedToDate + period.amount) * 100) / 100;
      claimed.remaining = Math.max(0, Math.round((claimed.remaining - period.amount) * 100) / 100);
      const next = claimed.periods.find((p) => p.status === AI_SCHEDULE_PERIOD_STATUS.PENDING);
      claimed.nextRunDate = next?.dueDate;
      if (!next) claimed.status = AI_SCHEDULE_STATUS.COMPLETED;
    }
    await claimed.save({ session });
    return { journalEntryId: String(entry._id), scheduleId: String(schedule._id), periodKey, ...(heldForReview ? { heldForReview } : {}) };
  });
}

/** Posts every due period of one approved schedule. A period that can't post stays pending and says why. */
export async function runSchedule(tenantId: string, scheduleId: unknown, now = new Date()) {
  const schedule = await AiSchedule.findOne({ _id: scheduleId, tenantId, status: AI_SCHEDULE_STATUS.APPROVED, approvedBy: { $ne: null }, scheduleType: { $in: SELF_POSTING_SCHEDULES } }).lean<IAiSchedule | null>();
  let posted = 0;
  const held: string[] = [];
  for (const period of schedule?.periods ?? []) {
    if (period.status !== AI_SCHEDULE_PERIOD_STATUS.PENDING || +new Date(period.dueDate) > +now) continue;
    const label = `${schedule!.scheduleType === AI_SCHEDULE_TYPE.DEPRECIATION ? "Depreciation" : "Prepaid expense"} ${period.periodKey}`;
    try {
      const result = await postSchedulePeriod({
        tenantId, schedule: schedule!, periodKey: period.periodKey,
        journal: {
          header: { journalType: "general", date: period.dueDate, ref: label },
          voucherType: VOUCHER_TYPE.JOURNAL,
          lineIds: [
            { accountId: schedule!.debitAccountId, label, debit: period.amount, credit: 0 },
            { accountId: schedule!.creditAccountId, label, debit: 0, credit: period.amount },
          ],
          createdBy: String(schedule!.approvedBy),
        },
      });
      if (result.heldForReview) held.push(`${period.periodKey}: waiting for review`);
      else posted++;
    } catch (error) {
      if (!(error instanceof PeriodAlreadyPostedError)) held.push(`${period.periodKey}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { posted, held };
}

/** Scheduler: every company's approved schedules with a period due. One failure never stops the rest. */
export async function runDueSchedules(now = new Date()) {
  await connectDB();
  const due = await AiSchedule.find({
    status: AI_SCHEDULE_STATUS.APPROVED, approvedBy: { $ne: null }, scheduleType: { $in: SELF_POSTING_SCHEDULES }, nextRunDate: { $lte: now },
  }, "tenantId").lean<Array<{ _id: unknown; tenantId: string }>>();
  let posted = 0;
  const problems: string[] = [];
  for (const s of due) {
    try {
      const run = await runSchedule(s.tenantId, s._id, now);
      posted += run.posted;
      problems.push(...run.held.map((h) => `${String(s._id)}: ${h}`));
    } catch (error) {
      problems.push(`${String(s._id)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { due: due.length, posted, held: problems.length, problems: problems.slice(0, 20) };
}
