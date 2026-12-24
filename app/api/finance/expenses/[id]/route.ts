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
import { GST_INPUT_ROLES, splitGst } from "@/lib/accounting/gst";
import { createPostedJournalEntry, PostingRuleError, reverseJournal } from "@/lib/accounting/posting";
import { FinancialTransactionError, runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { FiscalYearClosedError } from "@/lib/accounting/fiscalYearLock";

/** The screen sends every field back, so only a value that differs from the stored one is an edit. */
function changedFields(expense: any, body: Record<string, any>): string[] {
  const form = (field: string, value: any) => {
    if (["total", "taxAmount"].includes(field)) return Number(value) || 0;
    if (field === "isTaxIncluded") return Boolean(value);
    if (field === "gstInputEligible") return value !== false;
    if (field === "expenseDate") return value ? new Date(value).getTime() : 0;
    return String(value?._id ?? value ?? "").trim();
  };
  return Object.keys(body).filter((f) => f !== "status" && !POSTED_EXPENSE_FIELDS.includes(f as any) && form(f, body[f]) !== form(f, expense[f]));
}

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

    // Cancelling a posted expense reverses its journal in the same transaction.
    if (expense.status === DOCUMENT_STATUS.POSTED && body.status === DOCUMENT_STATUS.CANCELLED) {
      const today = new Date();
      await assertTransactionNotLocked(tenantId, TRANSACTION_LOCK_MODULE.PURCHASES, expense.expenseDate);
      await assertTransactionNotLocked(tenantId, TRANSACTION_LOCK_MODULE.PURCHASES, today);
      const cancelled = await runFinancialTransaction(async (tx) => {
        const claimed = await Expense.findOneAndUpdate(
          { _id: id, tenantId, status: DOCUMENT_STATUS.POSTED },
          { $set: { status: DOCUMENT_STATUS.CANCELLED } },
          { new: true, session: tx?.session ?? undefined },
        );
        if (!claimed) throw new FinancialTransactionError("This expense was changed by another request. Reload it and try again.", 409);
        if (!claimed.journalEntryId) throw new FinancialTransactionError("This expense has no linked journal. Reverse its entry with an adjustment journal.", 409);
        await reverseJournal(tenantId, claimed.journalEntryId, { date: today, ref: `Cancelled: ${claimed.description}`, createdBy: session.user.id }, tx);
        return claimed;
      });
      return NextResponse.json({ success: true, expense: cancelled });
    }

    // Approval is the only approval: it posts the journal in the same transaction. "posted" stays for expenses approved before that.
    const approves = body.status === DOCUMENT_STATUS.APPROVED && expense.status !== DOCUMENT_STATUS.APPROVED;
    if (approves || (body.status === DOCUMENT_STATUS.POSTED && expense.status !== DOCUMENT_STATUS.POSTED)) {
      const changed = changedFields(expense, body);
      if (changed.length) {
        return NextResponse.json(
          { error: `Save your changes before ${approves ? "approving" : "posting"} this expense (${changed.join(", ")}).`, code: "UNSAVED_CHANGES", fields: changed },
          { status: 409 },
        );
      }
      const expenseDate = expense.expenseDate || new Date();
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
      // COR-06: ineligible GST stays in the cost; eligible GST goes to IGST or CGST + SGST by place of supply.
      const taxAmount = expense.gstInputEligible === false ? 0 : Number(rawTax.toFixed(2));
      let gstParts = { cgst: 0, sgst: 0, igst: 0 };
      if (taxAmount > 0) {
        try {
          gstParts = splitGst(taxAmount, expense.supplierState ?? "", expense.placeOfSupply ?? "");
        } catch (gstError: any) {
          return NextResponse.json({ error: `${gstError.message} If this GST can't be claimed, mark it as not eligible.`, code: "GST_STATE_REQUIRED" }, { status: 400 });
        }
      }
      const netExpense = Number((total - taxAmount).toFixed(2));
      const entryName = `EXP/${expense._id.toString().slice(-6).toUpperCase()}`;

      expense = await runFinancialTransaction(async (tx) => {
        const sessionObj = tx?.session ?? null;
        // Atomic claim prevents concurrent double-posting of the same expense.
        const claimed = await Expense.findOneAndUpdate(
          { _id: id, tenantId, status: expense.status, updatedAt: expense.updatedAt },
          { $set: { status: DOCUMENT_STATUS.POSTED } },
          { new: true, session: sessionObj ?? undefined },
        );
        if (!claimed) {
          throw new FinancialTransactionError("This expense was already posted or changed. Reload it and try again.", 409);
        }

        let creditAccountId = expense.paymentAccountId;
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

        for (const head of ["cgst", "sgst", "igst"] as const) {
          if (!gstParts[head]) continue;
          const account = await getRoleAccount(tenantId, GST_INPUT_ROLES[head], { session: sessionObj });
          lineIds.push({ accountId: account._id, label: `${head.toUpperCase()} input — ${expense.description}`, debit: gstParts[head], credit: 0 });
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
          source: { eventType: "expense.posted", module: "expenses", docId: String(expense._id), docNumber: entryName },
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

    // An approval covers the figures that were approved: changing one sends the expense back to draft (as bills do).
    if (expense.status === DOCUMENT_STATUS.APPROVED && (!body.status || body.status === expense.status) && changedFields(expense, body).length) {
      body.status = DOCUMENT_STATUS.DRAFT;
    }

    expense = await Expense.findOneAndUpdate(
      { _id: id, tenantId, status: expense.status, updatedAt: expense.updatedAt }, // a stale save can't undo a posting
      { $set: body },
      { new: true },
    ).populate({
      path: "chatter.authorId",
      select: "name image",
      strictPopulate: false,
    });
    if (!expense) {
      return NextResponse.json({ error: "This expense was changed by another request. Reload it and try again." }, { status: 409 });
    }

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
