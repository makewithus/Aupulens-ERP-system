import { NextRequest, NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import JournalEntry from "@/models/finance/JournalEntry";
import { DOCUMENT_STATUS, VOUCHER_STATUS, TRANSACTION_LOCK_MODULE } from "@/lib/constants/statuses";
import { assertTransactionNotLocked, TransactionLockError } from "@/lib/accounting/transactionLock";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { inferOrigin } from "@/lib/accounting/postingGuardRunner";
import mongoose from "mongoose";
import { requestIdOf, snapshot, writeAccountingAudit } from "@/lib/accounting/audit";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    const userId = (session.user as any).id;
    const tenantIdCheck = requireTenantId(session);
    if (tenantIdCheck) return tenantIdCheck;
    const tenantId = (session.user as any).tenantId;

    await dbConnect();

    // 1. Fetch the original entry
    const originalEntry = await JournalEntry.findOne({ _id: id, tenantId });
    if (!originalEntry) {
      return NextResponse.json({ error: "Original entry not found" }, { status: 404 });
    }

    // 2. Validate states
    if (originalEntry.status !== DOCUMENT_STATUS.POSTED) {
      return NextResponse.json(
        { error: "Only posted journal entries can be reversed." },
        { status: 400 },
      );
    }

    if (originalEntry.isReversed) {
      return NextResponse.json(
        { error: "This journal entry has already been reversed." },
        { status: 400 },
      );
    }

    // C-20: the reversal is a new journal entry dated today (the original is not edited), so the Accountant lock is
    // checked on the reversal date, as the journal-entry routes do. Reversing an entry from a closed period into an open
    // one stays possible: that is the correction the bills route points users to.
    const reversalDate = new Date();
    try {
      await assertTransactionNotLocked(tenantId, TRANSACTION_LOCK_MODULE.ACCOUNTANT, reversalDate);
    } catch (lockError) {
      if (lockError instanceof TransactionLockError) {
        return NextResponse.json({ error: lockError.message }, { status: 403 });
      }
      throw lockError;
    }

    // 3. Swap debit and credit on lines
    const reversedLines = (originalEntry.lineIds || []).map((line: any) => {
      const lineObj = typeof line.toObject === "function" ? line.toObject() : { ...line };
      // Delete ID to let Mongoose generate new one
      delete lineObj._id;
      return {
        ...lineObj,
        debit: lineObj.credit || 0,
        credit: lineObj.debit || 0,
        label: `Reversal of [${originalEntry.header.name}]: ${lineObj.label || ""}`,
      };
    });

    // 4-5. Reversal journal, links and audit records commit together.
    const reversalRef = originalEntry.header.name;
    const before = snapshot(originalEntry);
    const reversalEntry = await runFinancialTransaction(async (tx) => {
      const reversal = await createPostedJournalEntry({
        tenantId,
        origin: originalEntry.origin ?? inferOrigin(originalEntry),
        header: {
          date: reversalDate,
          ref: `REV-${reversalRef}`,
          journalType: originalEntry.header.journalType,
        },
        voucherType: originalEntry.voucherType || "journal",
        lineIds: reversedLines,
        totals: {
          amountUntaxed: originalEntry.totals?.amountUntaxed || 0,
          amountTax: originalEntry.totals?.amountTax || 0,
          amountTotal: originalEntry.totals?.amountTotal || 0,
        },
        createdBy: userId,
        auditSource: "user",
        requestId: requestIdOf(req),
      }, tx);

      // Link the reversal entry to the original
      await JournalEntry.updateOne(
        { _id: reversal._id, tenantId },
        { $set: { reversedEntryId: originalEntry._id } },
        { session: tx?.session },
      );

      // The original's amounts and lines stay untouched; only the reversal link and chatter are added.
      originalEntry.isReversed = true;
      originalEntry.reversalEntryId = reversal._id as mongoose.Types.ObjectId;
      originalEntry.chatter.push({
        authorId: new mongoose.Types.ObjectId(userId),
        body: `Journal entry reversed by REV ${reversal.header.name}`,
        createdAt: new Date(),
      });
      await originalEntry.save({ session: tx?.session });

      await writeAccountingAudit(
        { tenantId, entityType: "JournalEntry", entityId: originalEntry._id, action: "reversed", actorId: userId, source: "user", before, after: originalEntry, requestId: requestIdOf(req) },
        tx?.session,
      );
      return reversal;
    });

    return NextResponse.json({
      success: true,
      message: "Journal entry reversed successfully",
      reversalEntry,
    });
  } catch (error: any) {
    console.error("Error reversing journal entry:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
