import { rejectForeignRecords } from "@/lib/tenant/foreignCustomer";
import Customer from "@/models/sales/Customer";
import Account from "@/models/finance/Account";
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
  requiresBalancedJournal,
  validateJournalLinesForPosting,
} from "@/lib/accounting/journal-validation";
import { applySemanticRulesAndClassify } from "@/lib/accounting/smart-rules";
import { PostingRuleError, runPostingGuard, toGuardLines } from "@/lib/accounting/postingGuardRunner";
import { assertTransactionNotLocked, TransactionLockError } from "@/lib/accounting/transactionLock";
import { dropFields, JOURNAL_AUDIT_FIELDS } from "@/lib/api/editableFields";
import { requestIdOf, writeAccountingAudit } from "@/lib/accounting/audit";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";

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
          .populate("lineIds.accountId")
          .populate("lineIds.partnerId").lean();

    if (!item)
      return NextResponse.json({ error: "Entry not found" }, { status: 404 });

    return NextResponse.json(item);
  } catch (error: any) {
    if (error instanceof PostingRuleError) return NextResponse.json(error.body, { status: error.status });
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
    const foreignRef = await rejectForeignRecords([[Account, (body.lineIds ?? []).map((l: any) => l.accountId)], [Customer, (body.lineIds ?? []).map((l: any) => l.partnerId)]], tenantId);
    if (foreignRef) return foreignRef;

    if (body.lineIds && Array.isArray(body.lineIds)) {
      let totalDebit = 0;
      let totalCredit = 0;

      for (const line of body.lineIds) {
        const debit = Number(line.debit) || 0;
        const credit = Number(line.credit) || 0;

        if (debit < 0 || credit < 0) {
          return NextResponse.json(
            { error: "Negative values are not allowed for debit or credit." },
            { status: 400 }
          );
        }
        
        totalDebit += debit;
        totalCredit += credit;
      }

      // Prevent unbalanced entries (allowing tiny float precision variances)
      if (Math.abs(totalDebit - totalCredit) > 0.001) {
        return NextResponse.json(
          { error: `Unbalanced journal entry: Total Debit (${totalDebit.toFixed(2)}) must exactly equal Total Credit (${totalCredit.toFixed(2)}).` },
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

      // Approval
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

    // ACC-05: a draft becoming posted here (manual, AI-drafted or approved journals) passes the posting guard.
    if (nextStatus === DOCUMENT_STATUS.POSTED && existing.status !== DOCUMENT_STATUS.POSTED) {
      const guard = await runPostingGuard(
        tenantId,
        {
          date: body.header?.date || existing.header?.date,
          origin: (existing as any).origin || "manual",
          voucherType: body.voucherType || existing.voucherType,
          createdBy: existing.createdBy ? String(existing.createdBy) : null,
          lines: toGuardLines(body.lineIds || existing.lineIds || []),
        },
        { journalName: existing.header?.name },
      );
      if (guard) body.ruleFlags = guard.flags;
    }

    const item = await runFinancialTransaction(async (tx) => {
      const updated = await JournalEntry.findOneAndUpdate({ _id: id, tenantId }, { $set: body }, { new: true, session: tx?.session });
      await writeAccountingAudit(
        {
          tenantId,
          entityType: "JournalEntry",
          entityId: id,
          action: nextStatus === DOCUMENT_STATUS.POSTED && existing.status !== DOCUMENT_STATUS.POSTED ? "posted" : "updated",
          actorId: userId,
          source: "user",
          before: existing,
          after: updated,
          requestId: requestIdOf(req),
        },
        tx?.session,
      );
      return updated;
    });

    return NextResponse.json(item);
  } catch (error: any) {
    if (error instanceof PostingRuleError) return NextResponse.json(error.body, { status: error.status });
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

    // Prevent deleting posted/validated vouchers
    if (
      existing.status === DOCUMENT_STATUS.POSTED ||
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

    await runFinancialTransaction(async (tx) => {
      await JournalEntry.findOneAndDelete({ _id: id, tenantId }, { session: tx?.session });
      await writeAccountingAudit(
        { tenantId, entityType: "JournalEntry", entityId: id, action: "deleted", actorId: (session.user as any).id, source: "user", before: existing, requestId: requestIdOf(req) },
        tx?.session,
      );
    });

    return NextResponse.json({ message: "Entry deleted" });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
