import { loadJournalParties, rejectForeignJournalRefs } from "@/lib/accounting/journalParties";
import { NextRequest, NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import JournalEntry from "@/models/finance/JournalEntry";
import {
  DOCUMENT_STATUS,
  isValidVoucherTransition,
  VOUCHER_STATUS,
  type VoucherStatus,
} from "@/lib/constants/statuses";
import {
  getJournalLineTotals,
  journalLinesAreBalanced,
  requiresBalancedJournal,
  validateJournalLinesForPosting,
} from "@/lib/accounting/journal-validation";
import { applySemanticRulesAndClassify } from "@/lib/accounting/smart-rules";
import { manualJournalRefusal } from "@/lib/accounting/manualJournal";
import { reverseIfDue } from "@/lib/accounting/scheduledReversals";
import { reverseOnProblem } from "@/lib/finance/journalForm";
import { AdjustmentApprovalError, clearJournalFlags, deleteDraftJournalEntry, isAwaitingReview, PostingRuleError, updateJournalEntry } from "@/lib/accounting/posting";
import { FiscalYearClosedError } from "@/lib/accounting/fiscalYearLock";
import { assertTransactionNotLocked, TransactionLockError } from "@/lib/accounting/transactionLock";
import { dropFields, JOURNAL_AUDIT_FIELDS } from "@/lib/api/editableFields";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await auth();
    if (!session)
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { id } = await params;
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
    await dbConnect();

    const item = await JournalEntry.findOne({ _id: id, tenantId })
          .populate("lineIds.accountId").lean();

    if (!item)
      return NextResponse.json({ error: "Entry not found" }, { status: 404 });

    await loadJournalParties([item], tenantId);
    return NextResponse.json(item);
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await auth();
    if (!session)
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { id } = await params;
    const body = await req.json();
    delete body.createdBy; // set once by the server
    const userId = (session.user as any).id;
    const tenantIdCheck = requireTenantId(session);
    if (tenantIdCheck) return tenantIdCheck;
    const tenantId = (session.user as any).tenantId;

    // ACC-05 (§66.3): a second user clears review flags, each with a reason.
    if (Array.isArray(body.clearFlags)) {
      await dbConnect();
      try {
        const cleared = await clearJournalFlags(tenantId, id, userId, body.clearFlags);
        if (!cleared) return NextResponse.json({ error: "Entry not found" }, { status: 404 });
        return NextResponse.json(cleared);
      } catch (flagError: any) {
        const status = /creator/.test(flagError.message) ? 403 : 400;
        return NextResponse.json({ error: flagError.message }, { status });
      }
    }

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

      // JRN-06: a draft may wait unbalanced; the check below covers the stored status.
      if (requiresBalancedJournal(body) && !journalLinesAreBalanced(body.lineIds)) {
        const totals = getJournalLineTotals(body.lineIds);
        return NextResponse.json(
          { error: `Unbalanced journal entry: Total Debit (${totals.debit.toFixed(2)}) must exactly equal Total Credit (${totals.credit.toFixed(2)}).` },
          { status: 400 }
        );
      }
    }

    await dbConnect();
    
    // Apply Smart Rules
    const classification = await applySemanticRulesAndClassify(body, tenantId);
    if (!classification.ok) {
      return NextResponse.json({ error: classification.error }, { status: 400 });
    }

    const existing = await JournalEntry.findOne({ _id: id, tenantId });
    if (!existing)
      return NextResponse.json({ error: "Entry not found" }, { status: 404 });

    try {
      await assertTransactionNotLocked(tenantId, "accountant", existing.header?.date);
      if (body.header?.date) {
        await assertTransactionNotLocked(tenantId, "accountant", body.header.date);
      }
    } catch (lockError) {
      if (lockError instanceof TransactionLockError) {
        return NextResponse.json({ error: lockError.message }, { status: 403 });
      }
      throw lockError;
    }

    const existingIsPosted =
      existing.voucherStatus === VOUCHER_STATUS.POSTED ||
      existing.status === DOCUMENT_STATUS.POSTED;
    if (
      existingIsPosted &&
      Object.keys(body).some((key) => key !== "chatter")
    ) {
      return NextResponse.json(
        { error: "Posted vouchers are immutable. Create a reversal entry instead." },
        { status: 400 },
      );
    }

    // MA-7: approval and validation stamps are set only by the transitions and quick-post below.
    dropFields(body, JOURNAL_AUDIT_FIELDS);

    if (body.reverseOn === "") body.reverseOn = null;
    const reverseOn = body.reverseOn === undefined ? existing.reverseOn : body.reverseOn;
    const reverseProblem = reverseOn && !existingIsPosted ? reverseOnProblem(reverseOn, body.header?.date ?? existing.header?.date) : null;
    if (reverseProblem) return NextResponse.json({ error: reverseProblem }, { status: 400 });

    const quickPostRequested =
      body.status === DOCUMENT_STATUS.POSTED &&
      !body.voucherStatus &&
      !existingIsPosted;

    // ─── Voucher status transition handling ───
    if (body.voucherStatus && body.voucherStatus !== existing.voucherStatus) {
      const currentStatus = existing.voucherStatus as VoucherStatus;
      const nextStatus = body.voucherStatus as VoucherStatus;

      if (!isValidVoucherTransition(currentStatus, nextStatus)) {
        return NextResponse.json(
          {
            error: `Invalid status transition: ${currentStatus} → ${nextStatus}`,
          },
          { status: 400 },
        );
      }

      if (nextStatus === VOUCHER_STATUS.VALIDATED) {
        body.validatedAt = new Date();
        body.validatedBy = userId;
      }

      // Approval (AT-22): nobody approves a journal they created.
      if (nextStatus === VOUCHER_STATUS.APPROVED && existing.createdBy && String(existing.createdBy) === String(userId)) {
        return NextResponse.json({ error: "You cannot approve a journal you created.", code: "SOD_VIOLATION" }, { status: 403 });
      }
      if (nextStatus === VOUCHER_STATUS.APPROVED) {
        body.approvalDetails = {
          ...existing.approvalDetails,
          approvedBy: userId,
          approvedAt: new Date(),
        };
      }

      // Rejection
      if (nextStatus === VOUCHER_STATUS.REJECTED) {
        body.approvalDetails = {
          ...existing.approvalDetails,
          rejectedBy: userId,
          rejectedAt: new Date(),
          reason: body.rejectionReason || "",
        };
      }

      // Post → update ledger timestamp, sync document status
      if (nextStatus === VOUCHER_STATUS.POSTED) {
        body.ledgerUpdatedAt = new Date();
        body.status = DOCUMENT_STATUS.POSTED;
      }

      // Re-draft on rejection
      if (nextStatus === VOUCHER_STATUS.DRAFT && currentStatus === VOUCHER_STATUS.REJECTED) {
        body.validatedAt = null;
        body.validatedBy = null;
        body.approvalDetails = {};
      }
    }

    if (quickPostRequested) {
      body.voucherStatus = VOUCHER_STATUS.POSTED;
      body.status = DOCUMENT_STATUS.POSTED;
      body.ledgerUpdatedAt = body.ledgerUpdatedAt || new Date();
      body.validatedAt = body.validatedAt || new Date();
      body.validatedBy = body.validatedBy || userId;
    }

    const nextVoucherStatus = body.voucherStatus || existing.voucherStatus;
    const nextStatus = body.status || existing.status;
    if (
      body.status === DOCUMENT_STATUS.POSTED &&
      existing.status !== DOCUMENT_STATUS.POSTED
    ) {
      body.ledgerUpdatedAt = body.ledgerUpdatedAt || new Date();
    }
    if (
      requiresBalancedJournal({
        status: nextStatus,
        voucherStatus: nextVoucherStatus,
      })
    ) {
      const lines = body.lineIds || existing.lineIds || [];
      const validationError = validateJournalLinesForPosting(lines);
      if (validationError) {
        return NextResponse.json({ error: validationError }, { status: 400 });
      }
    }

    const wantsPost = nextStatus === DOCUMENT_STATUS.POSTED && !existingIsPosted;
    if (wantsPost) {
      const stored = existing.toObject();
      const refusal = await manualJournalRefusal(tenantId, { ...stored, ...body, header: { ...stored.header, ...body.header } });
      if (refusal) return NextResponse.json(refusal, { status: 422 });
    }
    const item = await updateJournalEntry(tenantId, id, body, { reviewSoftFlags: true });

    if (wantsPost && isAwaitingReview(item)) {
      return NextResponse.json({ error: "NEEDS_REVIEW", message: "Another user must clear the review flags before this journal posts.", journal: item, flags: item?.ruleFlags }, { status: 409 });
    }
    return NextResponse.json(wantsPost && item ? await reverseIfDue(tenantId, item) : item);
  } catch (error: any) {
    if (error instanceof PostingRuleError) return NextResponse.json(error.body, { status: error.status });
    if (error instanceof FiscalYearClosedError) return NextResponse.json(error.body, { status: error.status });
    if (error instanceof AdjustmentApprovalError) return NextResponse.json(error.body, { status: error.status });
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await auth();
    if (!session)
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { id } = await params;
    const tenantIdCheck = requireTenantId(session);
    if (tenantIdCheck) return tenantIdCheck;
    const tenantId = (session.user as any).tenantId;
    await dbConnect();

    const existing = await JournalEntry.findOne({ _id: id, tenantId });
    if (!existing)
      return NextResponse.json({ error: "Entry not found" }, { status: 404 });

    // Prevent deleting posted, reversed, or approved vouchers
    if (
      existing.status === DOCUMENT_STATUS.POSTED ||
      existing.isReversed ||
      existing.voucherStatus === VOUCHER_STATUS.POSTED ||
      existing.voucherStatus === VOUCHER_STATUS.APPROVED
    ) {
      return NextResponse.json(
        { error: "Cannot delete posted or approved entries" },
        { status: 400 },
      );
    }

    try {
      await assertTransactionNotLocked(tenantId, "accountant", existing.header?.date);
    } catch (lockError) {
      if (lockError instanceof TransactionLockError) {
        return NextResponse.json({ error: lockError.message }, { status: 403 });
      }
      throw lockError;
    }

    await deleteDraftJournalEntry(tenantId, id, existing);

    return NextResponse.json({ message: "Entry deleted" });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
