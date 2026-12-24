import { NextRequest, NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import JournalEntry from "@/models/finance/JournalEntry";
import { DOCUMENT_STATUS, TRANSACTION_LOCK_MODULE } from "@/lib/constants/statuses";
import { assertTransactionNotLocked, TransactionLockError } from "@/lib/accounting/transactionLock";
import { reverseJournal, PostingRuleError } from "@/lib/accounting/posting";
import { FiscalYearClosedError } from "@/lib/accounting/fiscalYearLock";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { reverseOnProblem } from "@/lib/finance/journalForm";
import { dayToDate, planReversal } from "@/lib/accounting/scheduledReversals";
import { businessDate } from "@/lib/accounting/reportDate";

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

    // JRN-03: `date` (YYYY-MM-DD) reverses on that day: a later day is planned, null clears the plan. No date means today.
    const body = await req.json().catch(() => ({}));
    const day: unknown = body?.date;
    if (day === null) {
      await planReversal(tenantId, id, null, userId);
      return NextResponse.json({ success: true, message: "Planned reversal cancelled." });
    }
    const today = businessDate(new Date());
    if (day !== undefined) {
      const problem = reverseOnProblem(day, originalEntry.header?.date, true);
      if (problem) return NextResponse.json({ error: problem }, { status: 400 });
      if ((day as string) > today) {
        await planReversal(tenantId, id, day as string, userId);
        return NextResponse.json({ success: true, message: "Reversal planned.", reverseOn: day });
      }
    }

    // C-20: the reversal is a new journal entry dated today, or the day asked for (the original is not edited), so the Accountant lock is
    // checked on the reversal date, as the journal-entry routes do. Reversing an entry from a closed period into an open
    // one stays possible: that is the correction the bills route points users to.
    const reversalDate = day === undefined || day === today ? new Date() : dayToDate(day as string);
    try {
      await assertTransactionNotLocked(tenantId, TRANSACTION_LOCK_MODULE.ACCOUNTANT, reversalDate);
    } catch (lockError) {
      if (lockError instanceof TransactionLockError) {
        return NextResponse.json({ error: lockError.message }, { status: 403 });
      }
      throw lockError;
    }

    // 3. Create mirror reversal and mark original atomically in one transaction (LED-03: no in-place save outside tx)
    const reversalRef = originalEntry.header.name;
    const reversalEntry = await runFinancialTransaction(async (tx) =>
      reverseJournal(
        tenantId,
        id,
        {
          date: reversalDate,
          ref: `REV-${reversalRef}`,
          createdBy: userId,
          original: originalEntry as any,
          chatterEntry: {
            authorId: userId,
            body: `Journal entry reversed by REV-${reversalRef}`,
            createdAt: new Date(),
          },
        },
        tx,
      ),
    );
    if (!reversalEntry) {
      return NextResponse.json(
        { error: "This journal entry has already been reversed." },
        { status: 400 },
      );
    }

    return NextResponse.json({
      success: true,
      message: "Journal entry reversed successfully",
      reversalEntry,
    });
  } catch (error: any) {
    if (error instanceof FiscalYearClosedError) return NextResponse.json(error.body, { status: error.status });
    if (error instanceof PostingRuleError) return NextResponse.json(error.body, { status: error.status });
    if (error instanceof TransactionLockError) return NextResponse.json({ error: error.message }, { status: 403 });
    console.error("Error reversing journal entry:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
