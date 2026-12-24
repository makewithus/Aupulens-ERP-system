import { loadJournalParties, rejectForeignJournalRefs } from "@/lib/accounting/journalParties";
import { NextRequest, NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import JournalEntry from "@/models/finance/JournalEntry";
import {
  DOCUMENT_STATUS,
  VOUCHER_STATUS,
  VOUCHER_TYPE,
} from "@/lib/constants/statuses";
import { manualJournalRefusal } from "@/lib/accounting/manualJournal";
import { needsActionFilter, plannedReversalFilter, reverseIfDue } from "@/lib/accounting/scheduledReversals";
import { reverseOnProblem } from "@/lib/finance/journalForm";
import AiSchedule, { AI_SCHEDULE_STATUS } from "@/models/ai/AiSchedule";
import { createJournalEntry, isAwaitingReview, PostingRuleError } from "@/lib/accounting/posting";
import { FiscalYearClosedError } from "@/lib/accounting/fiscalYearLock";
import { getJournalLineTotals, journalLinesAreBalanced, requiresBalancedJournal } from "@/lib/accounting/journal-validation";
import { applySemanticRulesAndClassify } from "@/lib/accounting/smart-rules";
import { assertTransactionNotLocked, TransactionLockError } from "@/lib/accounting/transactionLock";
import { dropFields, JOURNAL_AUDIT_FIELDS } from "@/lib/api/editableFields";

export async function GET(req: NextRequest) {
  try {
    const session = await auth();
    if (!session)
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
    await dbConnect();

    const { searchParams } = new URL(req.url);
    const voucherType = searchParams.get("voucherType");
    const voucherStatus = searchParams.get("voucherStatus");
    const onlyVouchers = searchParams.get("onlyVouchers") === "true";
    const search = (searchParams.get("search") || "").trim();

    const page = Math.max(1, parseInt(searchParams.get("page") || "1"));
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get("limit") || "25")));
    const skip = (page - 1) * limit;

    const filter: any = { tenantId };
    if (voucherType) filter.voucherType = voucherType;
    if (voucherStatus) filter.voucherStatus = voucherStatus;
    if (onlyVouchers) filter.voucherType = filter.voucherType || { $exists: true, $ne: null };
    if (search) {
      const re = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      filter.$or = [
        { "header.name": re },
        { "header.ref": re },
        { "header.journalType": re },
      ];
    }

    const dateFrom = searchParams.get("dateFrom");
    const dateTo = searchParams.get("dateTo");
    if (dateFrom || dateTo) {
      const range: any = {};
      if (dateFrom && !isNaN(Date.parse(dateFrom))) range.$gte = new Date(dateFrom);
      if (dateTo && !isNaN(Date.parse(dateTo))) {
        const end = new Date(dateTo);
        end.setHours(23, 59, 59, 999);
        range.$lte = end;
      }
      if (Object.keys(range).length > 0) filter["header.date"] = range;
    }

    // JRN-04: the list by what needs action, and what repeats or reverses on its own.
    const view = searchParams.get("view");
    if (view === "action") filter.$and = [needsActionFilter()];
    if (view === "recurring") Object.assign(filter, plannedReversalFilter());

    const [total, items] = await Promise.all([
      JournalEntry.countDocuments(filter),
      JournalEntry.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate("lineIds.accountId", "code name accountCode accountName account_type accountClass")
        .lean(),
    ]);

    await loadJournalParties(items, tenantId);
    const schedules = view === "recurring"
      ? await AiSchedule.find({ tenantId, status: { $nin: [AI_SCHEDULE_STATUS.COMPLETED, AI_SCHEDULE_STATUS.CANCELLED] } }, "scheduleType status approvedBy frequency totalAmount remaining nextRunDate endDate")
          .sort({ nextRunDate: 1 }).limit(100).lean()
      : undefined;
    return NextResponse.json({ items, total, page, totalPages: Math.ceil(total / limit), ...(schedules ? { schedules } : {}) });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await auth();
    if (!session)
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const tenantIdCheck = requireTenantId(session);
    if (tenantIdCheck) return tenantIdCheck;
    const tenantId = (session.user as any).tenantId;
    // MA-7: approval and validation stamps come from the server (createJournalEntry stamps a posted entry).
    const body = dropFields(await req.json(), JOURNAL_AUDIT_FIELDS);
    const foreignRef = await rejectForeignJournalRefs(body.lineIds, tenantId);
    if (foreignRef) return foreignRef;

    if (body.lineIds && Array.isArray(body.lineIds)) {
      for (const line of body.lineIds) {
        const debit = Number(line.debit) || 0;
        const credit = Number(line.credit) || 0;

        if (debit < 0 || credit < 0) {
          return NextResponse.json(
            { error: "Negative values are not allowed for debit or credit." },
            { status: 400 }
          );
        }
      }

      // JRN-06: a draft may wait unbalanced; anything on its way to posting may not.
      if (requiresBalancedJournal(body) && !journalLinesAreBalanced(body.lineIds)) {
        const totals = getJournalLineTotals(body.lineIds);
        return NextResponse.json(
          { error: `Unbalanced journal entry: Total Debit (${totals.debit.toFixed(2)}) must exactly equal Total Credit (${totals.credit.toFixed(2)}).` },
          { status: 400 }
        );
      }
    }

    await dbConnect();

    try {
      await assertTransactionNotLocked(tenantId, "accountant", body.header?.date);
    } catch (lockError) {
      if (lockError instanceof TransactionLockError) {
        return NextResponse.json({ error: lockError.message }, { status: 403 });
      }
      throw lockError;
    }

    if (!body.reverseOn) delete body.reverseOn;
    const reverseProblem = body.reverseOn ? reverseOnProblem(body.reverseOn, body.header?.date || new Date()) : null;
    if (reverseProblem) return NextResponse.json({ error: reverseProblem }, { status: 400 });

    // Apply Smart Rules
    const classification = await applySemanticRulesAndClassify(body, tenantId);
    if (!classification.ok) {
      return NextResponse.json({ error: classification.error }, { status: 400 });
    }

    if (body.status === DOCUMENT_STATUS.POSTED || body.voucherStatus === VOUCHER_STATUS.POSTED) {
      const refusal = await manualJournalRefusal(tenantId, { ...body, origin: "manual" });
      if (refusal) return NextResponse.json(refusal, { status: 422 });
    }

    const entry = await createJournalEntry({
      ...body,
      voucherType: body.voucherType || VOUCHER_TYPE.JOURNAL,
      voucherStatus:
        body.voucherStatus ||
        (body.status === DOCUMENT_STATUS.POSTED
          ? VOUCHER_STATUS.POSTED
          : VOUCHER_STATUS.DRAFT),
      tenantId,
      createdBy: session.user.id,
      origin: "manual",
    }, null, { reviewSoftFlags: true });

    if (isAwaitingReview(entry)) {
      return NextResponse.json({ error: "NEEDS_REVIEW", message: "Saved as a draft: another user must clear the review flags before it posts.", journal: entry, flags: entry.ruleFlags }, { status: 409 });
    }
    return NextResponse.json(await reverseIfDue(tenantId, entry));
  } catch (error: any) {
    if (error instanceof PostingRuleError) return NextResponse.json(error.body, { status: error.status });
    if (error instanceof FiscalYearClosedError) return NextResponse.json(error.body, { status: error.status });
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
