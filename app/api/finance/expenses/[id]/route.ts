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
import { AccountRoleError, findRoleAccount, getRoleAccount } from "@/lib/accounting/accountRoles";
import { createPostedJournalEntry, PostingRuleError } from "@/lib/accounting/posting";
import { FinancialTransactionError, runFinancialTransaction } from "@/lib/accounting/financialTransaction";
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
    if (error instanceof FinancialTransactionError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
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

    // If status is being updated to "posted", handle Journal Entry creation atomically
    if (body.status === DOCUMENT_STATUS.POSTED && expense.status !== DOCUMENT_STATUS.POSTED) {
      const expenseDate = body.expenseDate ? new Date(body.expenseDate) : expense.expenseDate || new Date();
      // C-20: Purchases locks "expenses dated on/before the lock date".
      try {
        await assertTransactionNotLocked(tenantId, TRANSACTION_LOCK_MODULE.PURCHASES, expenseDate);
      } catch (lockError) {
        if (lockError instanceof TransactionLockError) {
          return NextResponse.json({ error: lockError.message }, { status: 403 });
        }
        throw lockError;
      }

      const total = Number(expense.total) || 0;
      const rawTax = Number(expense.taxAmount) || 0;
      if (rawTax < 0 || rawTax > total) {
        return NextResponse.json({ error: "Expense tax amount must be between zero and total." }, { status: 400 });
      }
      const taxAmount = Number(rawTax.toFixed(2));
      const netExpense = Number((total - taxAmount).toFixed(2));
      const entryName = `EXP/${expense._id.toString().slice(-6).toUpperCase()}`;

      expense = await runFinancialTransaction(async (tx) => {
        const sessionObj = tx?.session ?? null;
        // Atomic claim prevents concurrent double-posting of the same expense.
        const claimed = await Expense.findOneAndUpdate(
          { _id: id, tenantId, status: { $ne: DOCUMENT_STATUS.POSTED } },
          { $set: { status: DOCUMENT_STATUS.POSTED } },
          { new: true, session: sessionObj ?? undefined },
        );
        if (!claimed) {
          throw new FinancialTransactionError("Expense is already posted.", 409);
        }

        let creditAccountId = body.paymentAccountId || expense.paymentAccountId;
        if (!creditAccountId) {
          creditAccountId = (
            await getRoleAccount(tenantId, expense.paidBy === "company" ? "cash" : "salary_payable", { session: sessionObj })
          )._id;
        }

        const lineIds: any[] = [
          {
            accountId: expense.accountId, // Debit net expense (excl. recoverable GST input)
            label: expense.description,
            debit: netExpense,
            credit: 0,
          },
        ];

        if (taxAmount > 0) {
          const cgstAcc = await findRoleAccount(tenantId, "gst_input_cgst", { session: sessionObj });
          const sgstAcc = await findRoleAccount(tenantId, "gst_input_sgst", { session: sessionObj });
          if (cgstAcc && sgstAcc) {
            const half = Number((taxAmount / 2).toFixed(2));
            const rest = Number((taxAmount - half).toFixed(2));
            lineIds.push({ accountId: cgstAcc._id, label: `CGST input — ${expense.description}`, debit: half, credit: 0 });
            lineIds.push({ accountId: sgstAcc._id, label: `SGST input — ${expense.description}`, debit: rest, credit: 0 });
          } else {
            const igstAcc = await getRoleAccount(tenantId, "gst_input_igst", { session: sessionObj });
            lineIds.push({ accountId: igstAcc._id, label: `GST input — ${expense.description}`, debit: taxAmount, credit: 0 });
          }
        }

        lineIds.push({
          accountId: creditAccountId,
          ...(expense.paidBy === "employee" && expense.employeeId ? { partnerId: expense.employeeId } : {}),
          label: `Payment for: ${expense.description}`,
          debit: 0,
          credit: total,
        });

        const journalEntry = await createPostedJournalEntry({
          tenantId,
          origin: "expenses",
          header: {
            name: entryName,
            date: expenseDate,
            ref: expense.description,
            journalType: expense.paidBy === "company" ? "cash" : "general",
          },
          voucherType:
            expense.paidBy === "company" ? VOUCHER_TYPE.PAYMENT : VOUCHER_TYPE.JOURNAL,
          lineIds,
          totals: {
            amountUntaxed: netExpense,
            amountTax: taxAmount,
            amountTotal: total,
          },
          createdBy: session.user.id,
        }, tx);

        // Keep posted financial fields matched to the journal; allow only notes/chatter alongside status.
        const postSafeBody = pickFields(body, POSTED_EXPENSE_FIELDS);
        const updateSet = {
          ...postSafeBody,
          status: DOCUMENT_STATUS.POSTED,
          journalEntryId: journalEntry._id,
          chatter: [
            ...(postSafeBody.chatter || expense.chatter || []),
            {
              body: `Journal Entry ${entryName} generated and posted.`,
              type: "notification",
              authorId: session.user.id,
              createdAt: new Date(),
            },
          ],
        };

        return Expense.findOneAndUpdate(
          { _id: id, tenantId },
          { $set: updateSet },
          { new: true, session: sessionObj ?? undefined },
        );
      });

      if (expense) {
        await expense.populate({ path: "chatter.authorId", select: "name image", strictPopulate: false });
      }
      return NextResponse.json({ success: true, expense });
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
    if (error instanceof FinancialTransactionError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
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

    const existing = await Expense.findOne({ _id: id, tenantId });
    if (!existing)
      return NextResponse.json({ error: "Expense not found" }, { status: 404 });
    if (existing.status === DOCUMENT_STATUS.POSTED) {
      return NextResponse.json(
        { error: "Posted expenses cannot be deleted. Reverse the journal entry instead." },
        { status: 400 },
      );
    }

    await Expense.deleteOne({ _id: id, tenantId });

    return NextResponse.json({ success: true });
  } catch (error: any) {
    if (error instanceof FinancialTransactionError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof AccountRoleError) {
      return NextResponse.json({ error: error.message, code: error.code, role: error.role }, { status: error.status });
    }
    if (error instanceof FiscalYearClosedError) return NextResponse.json(error.body, { status: error.status });
    if (error instanceof PostingRuleError) return NextResponse.json(error.body, { status: error.status });
    if (error instanceof TransactionLockError) return NextResponse.json({ error: error.message }, { status: 403 });
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
