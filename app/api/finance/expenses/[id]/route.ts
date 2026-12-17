import User from "@/models/auth/User";
import { EXPENSE_FIELDS, EXPENSE_TRANSITIONS, POSTED_EXPENSE_FIELDS, pickFields } from "@/lib/api/editableFields";
import { rejectForeignRecords } from "@/lib/tenant/foreignCustomer";
import { NextRequest, NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import Expense from "@/models/finance/Expense";
import Account from "@/models/finance/Account";
import { DOCUMENT_STATUS, VOUCHER_TYPE, TRANSACTION_LOCK_MODULE } from "@/lib/constants/statuses";
import { assertTransactionNotLocked, TransactionLockError } from "@/lib/accounting/transactionLock";
import { AccountRoleError, getRoleAccount } from "@/lib/accounting/accountRoles";
import { createPostedJournalEntry, PostingRuleError } from "@/lib/accounting/posting";
import { FiscalYearClosedError } from "@/lib/accounting/fiscalYearLock";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await auth();
    if (!session)
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
    const { id } = await params;
    await dbConnect();

    const expense = await Expense.findOne({ _id: id, tenantId })
          .populate("employeeId", "name image")
          .populate("accountId", "name code accountName accountCode")
          .populate({
            path: "chatter.authorId",
            select: "name image",
            strictPopulate: false,
          }).lean();

    if (!expense)
      return NextResponse.json({ error: "Expense not found" }, { status: 404 });

    return NextResponse.json(expense);
  } catch (error: any) {
    if (error instanceof AccountRoleError) {
      return NextResponse.json({ error: error.message, code: error.code, role: error.role }, { status: error.status });
    }
    if (error instanceof FiscalYearClosedError) return NextResponse.json(error.body, { status: error.status });
    if (error instanceof PostingRuleError) return NextResponse.json(error.body, { status: error.status });
    if (error instanceof TransactionLockError) return NextResponse.json({ error: error.message }, { status: 403 });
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

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
    const { id } = await params;
    const body = pickFields(await req.json(), EXPENSE_FIELDS);

    await dbConnect();

    // Process chatter: handle populated authorId objects and set authorId for new messages
    if (body.chatter && Array.isArray(body.chatter)) {
      body.chatter = body.chatter.map((msg: any) => {
        let authorId = msg.authorId;
        if (authorId && typeof authorId === "object" && authorId._id) {
          authorId = authorId._id;
        } else if (!authorId) {
          authorId = session.user.id;
        }
        return {
          body: msg.body,
          type: msg.type || "comment",
          createdAt: msg.createdAt || new Date(),
          authorId,
        };
      });
    }

    let expense = await Expense.findOne({ _id: id, tenantId });

    if (!expense)
      return NextResponse.json({ error: "Expense not found" }, { status: 404 });

    if (body.status && !EXPENSE_TRANSITIONS[expense.status]?.includes(body.status)) {
      return NextResponse.json({ error: `An expense can't move from ${expense.status} to ${body.status}.` }, { status: 400 });
    }
    if (expense.status === DOCUMENT_STATUS.POSTED) {
      for (const field of Object.keys(body)) {
        if (field !== "status" && !POSTED_EXPENSE_FIELDS.includes(field as any)) delete body[field];
      }
    }
    const foreignRef = await rejectForeignRecords([[Account, [body.accountId, body.paymentAccountId]], [User, [body.employeeId, body.managerId]]], tenantId);
    if (foreignRef) return foreignRef;

    // If status is being updated to "posted", handle Journal Entry creation
    if (body.status === DOCUMENT_STATUS.POSTED && expense.status !== DOCUMENT_STATUS.POSTED) {
      // C-20: Purchases locks "expenses dated on/before the lock date": check the expense's own date (as edited in this
      // request) and the posting date its journal entry gets below, before anything is written.
      try {
        await assertTransactionNotLocked(tenantId, TRANSACTION_LOCK_MODULE.PURCHASES, body.expenseDate || expense.expenseDate);
        await assertTransactionNotLocked(tenantId, TRANSACTION_LOCK_MODULE.PURCHASES, new Date());
      } catch (lockError) {
        if (lockError instanceof TransactionLockError) {
          return NextResponse.json({ error: lockError.message }, { status: 403 });
        }
        throw lockError;
      }

      // 1. Find suitable credit account
      let creditAccountId = body.paymentAccountId || expense.paymentAccountId;

      if (!creditAccountId) {
        // ACC-08 roles. An employee-paid expense still credits AP (F12: employee_payable waits for the Expenses/HR rebuild).
        creditAccountId = (await getRoleAccount(tenantId, expense.paidBy === "company" ? "cash" : "ap_control"))._id;
      }

      // 2. Create Journal Entry
      const entryName = `EXP/${expense._id.toString().slice(-6).toUpperCase()}`;

      const journalEntry = await createPostedJournalEntry({
        tenantId,
        origin: "expenses",
        header: {
          name: entryName,
          date: new Date(),
          ref: expense.description,
          journalType: expense.paidBy === "company" ? "cash" : "purchase",
        },
        voucherType:
          expense.paidBy === "company" ? VOUCHER_TYPE.PAYMENT : VOUCHER_TYPE.PURCHASE,
        lineIds: [
          {
            accountId: expense.accountId, // Debit Expense
            label: expense.description,
            debit: expense.total,
            credit: 0,
          },
          {
            accountId: creditAccountId, // Credit Cash/Payable
            label: `Payment for: ${expense.description}`,
            debit: 0,
            credit: expense.total,
          },
        ],
        totals: {
          amountUntaxed: expense.total - (expense.taxAmount || 0),
          amountTax: expense.taxAmount || 0,
          amountTotal: expense.total,
        },
        createdBy: session.user.id,
      });

      body.journalEntryId = journalEntry._id;

      // Add notification to chatter
      body.chatter = [
        ...(expense.chatter || []),
        {
          body: `Journal Entry ${entryName} generated and posted.`,
          type: "notification",
          authorId: session.user.id,
          createdAt: new Date(),
        },
      ];
    }

    expense = await Expense.findOneAndUpdate(
      { _id: id, tenantId },
      { $set: body },
      { new: true },
    ).populate({
      path: "chatter.authorId",
      select: "name image",
      strictPopulate: false,
    });

    return NextResponse.json({ success: true, expense });
  } catch (error: any) {
    if (error instanceof AccountRoleError) {
      return NextResponse.json({ error: error.message, code: error.code, role: error.role }, { status: error.status });
    }
    if (error instanceof FiscalYearClosedError) return NextResponse.json(error.body, { status: error.status });
    if (error instanceof PostingRuleError) return NextResponse.json(error.body, { status: error.status });
    if (error instanceof TransactionLockError) return NextResponse.json({ error: error.message }, { status: 403 });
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

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
    const { id } = await params;
    await dbConnect();

    const expense = await Expense.findOneAndDelete({
      _id: id,
      tenantId,
    });

    if (!expense)
      return NextResponse.json({ error: "Expense not found" }, { status: 404 });

    return NextResponse.json({ success: true });
  } catch (error: any) {
    if (error instanceof AccountRoleError) {
      return NextResponse.json({ error: error.message, code: error.code, role: error.role }, { status: error.status });
    }
    if (error instanceof FiscalYearClosedError) return NextResponse.json(error.body, { status: error.status });
    if (error instanceof PostingRuleError) return NextResponse.json(error.body, { status: error.status });
    if (error instanceof TransactionLockError) return NextResponse.json({ error: error.message }, { status: 403 });
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
