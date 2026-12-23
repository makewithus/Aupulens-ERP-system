import { closedYearResponse } from "@/lib/accounting/lockResponse";
import Account from "@/models/finance/Account";
import Customer from "@/models/sales/Customer";
import { rejectForeignRecords } from "@/lib/tenant/foreignCustomer";
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Payment from "@/models/sales/Payment";
import {
  validateAllocations,
  validateAllocationAmounts,
  applyAllocationsToInvoices,
  receiptFx,
  reverseAllocationsOnInvoices,
} from "@/lib/sales/paymentAllocation";
import { postCustomerPaymentJournal, type CustomerPaymentSnapshot } from "@/lib/accounting/payments";
import { normalizeCurrency } from "@/lib/accounting/fxRate";
import { PAYMENT_STATUS, SALES_INVOICE_STATUS, TRANSACTION_LOCK_MODULE } from "@/lib/constants/statuses";
import { assertTransactionNotLocked, TransactionLockError } from "@/lib/accounting/transactionLock";
import "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import "@/models/finance/Account";
import { runFinancialTransaction, reloadUnchanged, FinancialTransactionError } from "@/lib/accounting/financialTransaction";
import { reversePostedJournals, type PostingTx } from "@/lib/accounting/posting";

const ZERO_PAYMENT_SNAPSHOT: CustomerPaymentSnapshot = {
  allocatedTotal: 0,
  unusedAmount: 0,
  bankCharges: 0,
  tdsAmount: 0,
};

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await auth();
    if (!session?.user?.tenantId) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    await connectDB();
    const { id } = await params;
    const payment = await (Payment as any)
      .findOne({ _id: id, tenantId: session.user.tenantId })
      .populate("customerId", "header contact_details")
      .populate("allocations.invoiceId", "number totalAmount")
      .populate("depositToAccountId", "name code")
      .lean();

    if (!payment) {
      return NextResponse.json({ success: false, message: "Payment not found" }, { status: 404 });
    }
    return NextResponse.json({ success: true, data: payment });
  } catch (error: any) {
    console.error("Payment GET error:", error);
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}

/**
 * Handles both "edit a draft/re-save" and "void a paid payment". Either way,
 * any previously-applied allocations are reversed first (a no-op if the
 * payment was still a draft), then re-applied if the resulting status is
 * "paid" — this keeps invoice paid/due state correct across edits, not just
 * on first save.
 */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await auth();
    if (!session?.user?.tenantId) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    await connectDB();
    const tenantId = session.user.tenantId;
    const { id } = await params;
    const body = await request.json();

    const foreignRef = await rejectForeignRecords([[Customer, [body.customerId]], [Account, [body.depositToAccountId, body.tdsAccountId]], [SalesInvoice, (body.allocations ?? []).map((a: any) => a.invoiceId)]], tenantId);
    if (foreignRef) return foreignRef;
    const payment = await Payment.findOne({ _id: id, tenantId });
    if (!payment) {
      return NextResponse.json({ success: false, message: "Payment not found" }, { status: 404 });
    }

    // C-20: this route writes to invoices (reversing allocations) before posting, so a locked Sales period must be
    // refused here, before any write. A posted payment's own date is locked too; a draft-only edit never posts.
    const lockRefusal = async (dates: (Date | undefined | null)[]) => {
      try {
        for (const date of dates) if (date) await assertTransactionNotLocked(tenantId, TRANSACTION_LOCK_MODULE.SALES, date);
        return null;
      } catch (lockError) {
        if (lockError instanceof TransactionLockError) return NextResponse.json({ success: false, message: lockError.message }, { status: 403 });
        throw lockError;
      }
    };

    // C-46b: void and edit run in one transaction (replica set). The payment is reloaded and must be unchanged since
    // it was validated (409 otherwise; a repeated void is a no-op); invoices are re-validated inside it; invoice rows,
    // journal and payment commit or roll back together. Concurrent requests write-conflict and are retried.
    let transactional = false;
    const savedPayment = async (write: (fresh: any, tx: PostingTx | null) => Promise<any>) => {
      const result = await runFinancialTransaction(async (tx) => {
        transactional = !!tx;
        if (!tx) return write(payment, null);
        const current: any = await Payment.findOne({ _id: id, tenantId }, null, { session: tx.session });
        if (body.action === "void" && current?.status === PAYMENT_STATUS.VOID) return current;
        return write(await reloadUnchanged(Payment as any, { _id: id, tenantId }, payment as any, tx), tx);
      });
      if (transactional) result.$session(null); // the session ended with the transaction
      return NextResponse.json({ success: true, data: result });
    };
    const failure = (error: any) =>
      closedYearResponse(error) ?? NextResponse.json({ success: false, message: error.message }, { status: error instanceof FinancialTransactionError ? error.status : 400 });

    if (body.action === "void") {
      if (payment.status === PAYMENT_STATUS.PAID) {
        const refused = await lockRefusal([payment.paymentDate]);
        if (refused) return refused;
      }
      try {
        return await savedPayment(async (fresh, tx) => {
          if (fresh.status === PAYMENT_STATUS.PAID) await reverseAllocationsOnInvoices(tenantId, String(fresh._id), tx);
          fresh.status = PAYMENT_STATUS.VOID;
          // Posts a reversing entry (mirror-image of whatever was last
          // posted) — never mutates the original journal entry.
          await postCustomerPaymentJournal({ payment: fresh, tenantId, createdBy: session.user.id, current: ZERO_PAYMENT_SNAPSHOT, tx });
          await fresh.save(tx ? { session: tx.session } : {});
          return fresh;
        });
      } catch (postingError: any) {
        return failure(postingError);
      }
    }

    const amountReceived = body.amountReceived !== undefined ? Number(body.amountReceived) : payment.amountReceived;
    const bankCharges = body.bankCharges !== undefined ? Number(body.bankCharges) || 0 : payment.bankCharges;
    const taxDeducted = body.taxDeducted !== undefined ? !!body.taxDeducted : payment.taxDeducted;
    const tdsAmount = taxDeducted ? Number(body.tdsAmount ?? payment.tdsAmount) || 0 : 0;
    const allocations = (body.allocations || payment.allocations).filter(
      (a: any) => a.invoiceId && Number(a.amount) > 0,
    );

    let unusedAmount: number;
    try {
      unusedAmount = validateAllocations(allocations, amountReceived, bankCharges, tdsAmount);
    } catch (e: any) {
      return NextResponse.json({ success: false, message: e.message }, { status: 400 });
    }

    const wantsPaid = body.status === PAYMENT_STATUS.PAID;
    {
      const newPaymentDate = body.paymentDate ? new Date(body.paymentDate) : payment.paymentDate;
      const refused = await lockRefusal([
        payment.status === PAYMENT_STATUS.PAID ? payment.paymentDate : null, // reclass or reversal of what was posted
        wantsPaid ? newPaymentDate : null, // what will be posted
      ]);
      if (refused) return refused;
    }
    // C-46b: run once up front and again inside the transaction, against the invoices it then writes.
    const invoiceIds = allocations.map((a: any) => a.invoiceId);
    const loadAndCheckInvoices = async (txSession: any = null): Promise<{ invoices: any[]; problem: string | null; fx?: Awaited<ReturnType<typeof receiptFx>> }> => {
      // COR-18: the stored rate stands unless a new one is given. A posted receipt can't change currency: its bank
      // line holds units of the old one.
      const stored = normalizeCurrency(payment.currencyId);
      const checkFx = async (invoices: any[]) => {
        const currency = normalizeCurrency(invoices[0]?.currencyId ?? body.currencyId ?? (invoices.length ? "INR" : stored));
        if (payment.status === PAYMENT_STATUS.PAID && currency !== stored) throw new Error(`This payment was posted in ${stored}. Void it and record a new one in ${currency}.`);
        return receiptFx({
          tenantId, invoices, allocations, paymentId: payment._id,
          currencyId: body.currencyId ?? (invoices.length ? undefined : stored),
          exchangeRate: body.exchangeRate ?? (currency === stored ? payment.exchangeRate : undefined),
        });
      };
      if (!wantsPaid || !allocations.length) {
        try {
          return { invoices: [], problem: null, fx: await checkFx([]) };
        } catch (e: any) {
          return { invoices: [], problem: e.message as string };
        }
      }
      // Same guard as the create route: a draft/cancelled invoice's status
      // never auto-derives from resolveInvoiceStatus, so allowing it here
      // would silently attach a "paid" payment with no visible effect.
      const invoices: any[] = await (SalesInvoice as any)
        .find({ _id: { $in: invoiceIds }, tenantId, customerId: body.customerId || payment.customerId }, null, { session: txSession })
        .select("_id number status totalAmount payments taxes currencyId exchangeRate")
        .lean();
      if (new Set(invoiceIds.map(String)).size !== invoiceIds.length || invoices.length !== invoiceIds.length) return { invoices, problem: "Select each invoice once and only for this customer." };
      if (tdsAmount > 0 && invoices.some((inv: any) => Number(inv.taxes?.tds) > 0)) return { invoices, problem: "TDS is already recorded on an allocated invoice." };
      const blocked = invoices.find(
        (inv: any) => inv.status === SALES_INVOICE_STATUS.DRAFT || inv.status === SALES_INVOICE_STATUS.CANCELLED,
      );
      if (blocked) return { invoices, problem: `Invoice ${blocked.number} is ${blocked.status} and cannot receive a payment.` };
      // This payment's own rows are excluded, so `payments` reflects every OTHER
      // payment's contribution — exactly what's needed to validate the new
      // allocation amounts against each invoice's true remaining balance.
      try {
        validateAllocationAmounts(allocations, invoices.map((inv: any) => ({ ...inv, payments: (inv.payments || []).filter((p: any) => String(p.paymentId) !== String(payment._id)) })) as any);
        return { invoices, problem: null, fx: await checkFx(invoices) };
      } catch (e: any) {
        return { invoices, problem: e.message as string };
      }
    };
    const precheck = await loadAndCheckInvoices();
    if (precheck.problem) return NextResponse.json({ success: false, message: precheck.problem }, { status: 400 });

    // Reconcile the GL to this payment's new state — a no-op (idempotent)
    // if nothing allocation/charge/TDS-relevant actually changed, a full
    // reversal if going from paid back to draft, or a clean reclass entry
    // if only the allocation mix shifted. Reversing the old invoice rows,
    // posting and applying the new rows are all-or-nothing (C-46b).
    const allocatedTotal = allocations.reduce((acc: number, a: any) => acc + (Number(a.amount) || 0), 0);
    const journalEntryCountBefore = payment.journalEntryIds?.length || 0;
    try {
      return await savedPayment(async (fresh, tx) => {
        const { invoices, problem, fx } = tx ? await loadAndCheckInvoices(tx.session) : precheck;
        if (problem || !fx) throw new FinancialTransactionError(problem ?? "The invoices could not be checked.", 400);
        if (fresh.status === PAYMENT_STATUS.PAID) await reverseAllocationsOnInvoices(tenantId, String(fresh._id), tx);
        fresh.customerId = body.customerId || fresh.customerId;
        fresh.currencyId = fx.currencyId;
        fresh.exchangeRate = fx.exchangeRate;
        fresh.amountReceived = amountReceived;
        fresh.bankCharges = bankCharges;
        fresh.mode = body.mode || fresh.mode;
        fresh.depositToAccountId = body.depositToAccountId || fresh.depositToAccountId;
        fresh.reference = body.reference ?? fresh.reference;
        if (body.chequeNumber !== undefined) {
          fresh.chequeNumber = typeof body.chequeNumber === "string" && body.chequeNumber.trim() ? body.chequeNumber.trim() : undefined;
        }
        fresh.taxDeducted = taxDeducted;
        fresh.tdsAccountId = taxDeducted ? body.tdsAccountId ?? fresh.tdsAccountId : undefined;
        fresh.tdsAmount = tdsAmount;
        fresh.allocations = allocations;
        fresh.unusedAmount = unusedAmount;
        fresh.notes = body.notes ?? fresh.notes;
        fresh.paymentDate = body.paymentDate ? new Date(body.paymentDate) : fresh.paymentDate;
        fresh.status = wantsPaid ? PAYMENT_STATUS.PAID : PAYMENT_STATUS.DRAFT;

        await postCustomerPaymentJournal({
          payment: fresh,
          tenantId,
          createdBy: session.user.id,
          current: wantsPaid ? { allocatedTotal, unusedAmount, bankCharges, tdsAmount, ...fx.snapshot } : ZERO_PAYMENT_SNAPSHOT,
          invoiceNumbers: invoices.map((inv) => inv.number),
          tx,
        });
        if (fresh.status === PAYMENT_STATUS.PAID && allocations.length) {
          await applyAllocationsToInvoices({
            tenantId,
            paymentId: String(fresh._id),
            paymentNumber: fresh.paymentNumber,
            paymentDate: fresh.paymentDate,
            mode: fresh.mode,
            allocations,
            tx,
          });
        }
        await fresh.save(tx ? { session: tx.session } : {});
        return fresh;
      });
    } catch (postingError: any) {
      // shortcut: standalone dev mongod has no transactions; only the new journals are undone there (production refuses with 503).
      const newJournalEntryIds = transactional ? [] : (payment.journalEntryIds || []).slice(journalEntryCountBefore);
      if (newJournalEntryIds.length) {
        await reversePostedJournals(tenantId, newJournalEntryIds, {
          ref: `Rollback failed payment edit ${payment.paymentNumber || payment._id}`,
          createdBy: session.user.id,
        });
      }
      return failure(postingError);
    }
  } catch (error: any) {
    console.error("Payment PATCH error:", error);
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}
