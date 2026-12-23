import { closedYearResponse } from "@/lib/accounting/lockResponse";
import Product from "@/models/inventory/Product";
import BankAccount from "@/models/finance/BankAccount";
import Customer from "@/models/sales/Customer";
import { rejectForeignRecords } from "@/lib/tenant/foreignCustomer";
import { validateQuoteInput } from "@/lib/sales/quoteValidation";
import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { auth } from "@/auth";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Organization from "@/models/admin/Organization";
import { PaymentValidationError, normalizeCurrency, resolveFxRate } from "@/lib/accounting/fxRate";
import "@/models/sales/Customer"; // side-effect import: registers "Customer" for .populate("customerId") below
import "@/models/finance/BankAccount"; // side-effect import: registers "BankAccount" for .populate("bankAccountId") below
import { computeInvoiceTotals } from "@/lib/sales/invoiceMath";
import { invoiceAmounts, resolveInvoiceStatus } from "@/lib/sales/invoiceStatus";
import { SALES_INVOICE_STATUS } from "@/lib/constants/statuses";
import { postSalesInvoiceJournal, type SalesInvoiceSnapshot } from "@/lib/accounting/salesInvoicePosting";
import { settleInvoiceShortfallWithSystemPayment } from "@/lib/sales/paymentAllocation";
import { advanceSaleOrderOnInvoicePaid } from "@/lib/sales/q2cSync";
import { FinancialTransactionError, runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { applyNewSplitPayments, depositAccountError, paidTotal, parseNewPayments, retryOnDuplicateJournalName } from "@/lib/sales/invoiceSplitPayments";
import { validateInvoiceTaxRequirements } from "@/lib/tax/invoiceValidation";

const ZERO_SNAPSHOT: SalesInvoiceSnapshot = { taxableAmount: 0, totalTax: 0, tcsAmount: 0, tdsAmount: 0 };
const REVENUE_RECOGNIZED_STATUSES = new Set([
  SALES_INVOICE_STATUS.SAVED,
  SALES_INVOICE_STATUS.PARTIALLY_PAID,
  SALES_INVOICE_STATUS.PAID,
  SALES_INVOICE_STATUS.OVERDUE,
]);

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await auth();
    if (!session?.user?.tenantId) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    await connectDB();
    const { id } = await params;
    const invoice = await (SalesInvoice as any)
      .findOne({ _id: id, tenantId: session.user.tenantId })
      .populate("customerId")
      .populate("bankAccountId")
      .lean();

    if (!invoice) {
      return NextResponse.json({ success: false, message: "Invoice not found" }, { status: 404 });
    }

    // F39 #9: the detail screen shows these server figures as-is.
    return NextResponse.json({ success: true, data: { ...invoice, ...invoiceAmounts(invoice) } });
  } catch (error: any) {
    console.error("Sales Invoice GET error:", error);
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}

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
    for (const key of ["tenantId", "createdBy", "postedSnapshot", "journalEntryIds", "sourceQuoteId", "_id"]) delete body[key];
    delete body.tenantId;
    delete body.number; // Immutable once assigned
    // COR-17: the ledger sign and the invoice it reverses are fixed at creation.
    delete body.isCreditNote;
    delete body.originalInvoiceId;
    // MA-1: stored payment rows are server-owned (the form used to send them back without their `paymentId`, which
    // detached real Payments). New payments arrive only as `newPayments`.
    const parsedPayments = parseNewPayments(body.newPayments);
    delete body.payments;
    delete body.newPayments;
    if ("error" in parsedPayments) return NextResponse.json({ success: false, message: parsedPayments.error }, { status: 400 });
    const newPayments = parsedPayments.rows;
    const foreignRef = await rejectForeignRecords([[Customer, [body.customerId]], [BankAccount, [body.bankAccountId]], [Product, (body.lineItems ?? []).map((l: any) => l.itemId)]], tenantId);
    if (foreignRef) return foreignRef;

    // Read for validation; the write below re-reads it inside the transaction.
    const invoice = await (SalesInvoice as any).findOne({ _id: id, tenantId });
    if (!invoice) {
      return NextResponse.json({ success: false, message: "Invoice not found" }, { status: 404 });
    }
    if (invoice.isHistoryOnly) {
      return NextResponse.json(
        { success: false, code: "READ_ONLY_HISTORY", error: "Imported prior-period history invoices are read-only." },
        { status: 409 },
      );
    }
    const existing = invoice.toObject();

    const merged = { ...existing, ...body };
    const isDraft = merged.status === SALES_INVOICE_STATUS.DRAFT;
    const requestedStatus = merged.status || SALES_INVOICE_STATUS.SAVED;
    const leavesIssued = requestedStatus === SALES_INVOICE_STATUS.DRAFT || requestedStatus === SALES_INVOICE_STATUS.CANCELLED;
    const rollbackRefusal = (stored: any) =>
      leavesIssued && stored.status !== SALES_INVOICE_STATUS.DRAFT && stored.status !== SALES_INVOICE_STATUS.CANCELLED && (stored.payments || []).length > 0
        ? "This invoice has recorded payments, so it can't be moved back to draft or cancelled. Void its payments in Payments first."
        : null;
    // D-16.5: reversing the sale would leave its receipts posted against a receivable that no longer exists.
    const refusedRollback = rollbackRefusal(existing);
    if (refusedRollback) return NextResponse.json({ success: false, message: refusedRollback }, { status: 409 });
    if (newPayments.length) {
      if (leavesIssued) {
        return NextResponse.json({ success: false, message: "Payments can't be recorded on a draft or cancelled invoice. Save the invoice first." }, { status: 400 });
      }
      const depositError = await depositAccountError(tenantId, newPayments);
      if (depositError) return NextResponse.json({ success: false, message: depositError }, { status: 400 });
    }

    if (!isDraft) {
      if (!merged.customerId) {
        return NextResponse.json({ success: false, message: "Customer is required" }, { status: 400 });
      }
      if (!Array.isArray(merged.lineItems) || merged.lineItems.length === 0) {
        return NextResponse.json({ success: false, message: "At least one line item is required" }, { status: 400 });
      }
      const taxRequirementError = await validateInvoiceTaxRequirements(tenantId, merged.lineItems);
      if (taxRequirementError) {
        return NextResponse.json({ success: false, message: taxRequirementError }, { status: 400 });
      }
    }

    const org = await Organization.findOne({ subdomain: tenantId }).lean();
    const sellerState = (org as any)?.settings?.state;

    // COR-18: re-validate FX rate when currency or rate changes (or when switching away from INR).
    if ("currencyId" in body || "currency" in body || "exchangeRate" in body) {
      const nextCurrency = normalizeCurrency(body.currencyId ?? body.currency ?? existing.currencyId);
      const currencyChanged = nextCurrency !== normalizeCurrency(existing.currencyId);
      try {
        const fx = await resolveFxRate(tenantId, nextCurrency, body.exchangeRate ?? (currencyChanged ? undefined : existing.exchangeRate));
        body.currencyId = fx.currencyId;
        body.exchangeRate = fx.exchangeRate;
      } catch (err) {
        if (err instanceof PaymentValidationError) return NextResponse.json({ success: false, message: err.message }, { status: err.status });
        throw err;
      }
    }

    const financialIssues = merged.lineItems?.length ? validateQuoteInput({ ...merged, lineItems: merged.lineItems }) : [];
    if (financialIssues.length) return NextResponse.json({ success: false, message: financialIssues.join(" "), code: "BUSINESS_RULE" }, { status: 400 });
    const totals = computeInvoiceTotals({
      lineItems: merged.lineItems || [],
      itemLevelDiscountPercent: merged.itemLevelDiscountPercent || 0,
      additionalCharges: merged.additionalCharges || [],
      extraDiscount: merged.extraDiscount || 0,
      extraDiscountMode: merged.extraDiscountMode || "amount",
      roundOff: !!merged.roundOff,
      sellerState,
      placeOfSupply: merged.placeOfSupply,
      tdsRate: merged.taxes?.tds || 0,
      tcsRate: merged.taxes?.tcs || 0,
    });

    const status = resolveInvoiceStatus({
      requestedStatus,
      totalAmount: totals.totalAmount,
      payments: existing.payments || [],
      markedFullyPaid: merged.markedFullyPaid,
      dueDate: merged.dueDate,
    });

    // Same fix as the POST route: lineItems[].lineTotal is required by the
    // schema but never sent by the InvoiceForm UI — merge computeInvoiceTotals'
    // per-line lineTotal back in here rather than trusting the client to
    // supply it. This is also what unblocks recording a payment against an
    // invoice whose lineTotal was never set on creation (applyAllocationsToInvoices
    // re-saves the whole document, which re-validates every path).
    const lineItemsWithTotals = (merged.lineItems || []).map((li: any, i: number) => {
      const computed = totals.computedLines[i];
      return {
        ...li,
        gross: computed?.gross ?? li.gross,
        lineDiscountAmount: computed?.lineDiscountAmount ?? li.lineDiscountAmount,
        taxableValue: computed?.taxableValue ?? li.taxableValue,
        taxAmount: computed?.taxAmount ?? li.taxAmount,
        lineTotal: computed?.lineTotal ?? 0,
      };
    });

    const update = {
      ...body,
      lineItems: lineItemsWithTotals,
      taxableAmount: totals.taxableAmount,
      totalDiscount: totals.totalDiscount,
      totalAmount: totals.totalAmount,
      taxes: {
        tds: merged.taxes?.tds || 0,
        tcs: merged.taxes?.tcs || 0,
        gstBreakup: totals.gstBreakup,
      },
      status,
    };

    // Reconcile the GL to this invoice's new state — a no-op if nothing
    // revenue-relevant changed, a reclass if amounts changed, or a full
    // reversal if the invoice moved back to draft/cancelled. See the POST
    // route and lib/accounting/salesInvoicePosting.ts for why this exists.
    const nextSnapshot: SalesInvoiceSnapshot = REVENUE_RECOGNIZED_STATUSES.has(status as any)
      ? { taxableAmount: totals.taxableAmount, totalTax: totals.totalTax, tcsAmount: totals.tcsAmount, tdsAmount: totals.tdsAmount, cgst: totals.cgst, sgst: totals.sgst, igst: totals.igst, roundOffAmount: totals.roundOffAmount }
      : ZERO_SNAPSHOT;

    // MA-1: the invoice edit, its journal reconciliation, new payments (each a real Payment + receipt journal) and the
    // "Mark as fully paid" shortfall payment commit together, on the invoice as stored at that moment.
    let saved: any;
    try {
      saved = await retryOnDuplicateJournalName(() =>
        runFinancialTransaction(async (tx) => {
          const doc = await (SalesInvoice as any).findOne({ _id: id, tenantId }).session(tx?.session ?? null);
          if (!doc) throw new FinancialTransactionError("Invoice not found", 404);
          const refused = rollbackRefusal(doc.toObject());
          if (refused) throw new FinancialTransactionError(refused, 409);

          // COR-18: receipts and credit notes were booked at the stored rate; a new one would leave them unmatched.
          if ("exchangeRate" in update && (update.currencyId !== normalizeCurrency(doc.currencyId) || update.exchangeRate !== (doc.exchangeRate ?? 1))) {
            const linked = (doc.payments || []).length > 0 || Boolean(doc.originalInvoiceId) ||
              Boolean(await (SalesInvoice as any).exists({ tenantId, originalInvoiceId: doc._id, status: { $ne: SALES_INVOICE_STATUS.CANCELLED } }).session(tx?.session ?? null));
            if (linked) throw new FinancialTransactionError("The currency or exchange rate can't change: this invoice has payments or a linked credit note.", 409);
          }

          const previousInvoiceDate = doc.invoiceDate; // the period this invoice was posted in, before any date edit (C-20)
          Object.assign(doc, update);
          await postSalesInvoiceJournal({ invoice: doc, tenantId, createdBy: session.user.id, current: nextSnapshot, previousInvoiceDate, tx });
          await applyNewSplitPayments({ tenantId, invoice: doc, rows: newPayments, createdBy: session.user.id, tx });

          // Same "Mark as fully paid" GL-blind fix as the POST route: a real payment for the remainder only.
          const shortfall = Math.round((totals.totalAmount - paidTotal(doc.payments)) * 100) / 100;
          if (doc.markedFullyPaid && !leavesIssued && shortfall > 0.005) {
            await settleInvoiceShortfallWithSystemPayment({
              tenantId,
              customerId: String(doc.customerId),
              invoice: doc,
              amount: shortfall,
              createdBy: session.user.id,
              paymentDate: doc.invoiceDate,
              tx,
            });
          }

          doc.status = resolveInvoiceStatus({ requestedStatus, totalAmount: totals.totalAmount, payments: doc.payments, markedFullyPaid: doc.markedFullyPaid, dueDate: doc.dueDate });
          await doc.save(tx ? { session: tx.session } : {});
          return doc;
        }),
      );
    } catch (postingError: any) {
      const closed = closedYearResponse(postingError);
      if (closed) return closed;
      const status = postingError instanceof FinancialTransactionError ? postingError.status : 400;
      return NextResponse.json({ success: false, message: postingError.message }, { status });
    }
    saved.$session(null); // that session has ended
    if (saved.status === SALES_INVOICE_STATUS.PAID) {
      await advanceSaleOrderOnInvoicePaid(tenantId, saved._id);
    }

    return NextResponse.json({ success: true, data: saved });
  } catch (error: any) {
    console.error("Sales Invoice PATCH error:", error);
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await auth();
    if (!session?.user?.tenantId) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    await connectDB();
    const { id } = await params;
    const invoice = await (SalesInvoice as any).findOne({ _id: id, tenantId: session.user.tenantId });

    if (!invoice) {
      return NextResponse.json({ success: false, message: "Invoice not found" }, { status: 404 });
    }
    if (invoice.isHistoryOnly) {
      return NextResponse.json(
        { success: false, code: "READ_ONLY_HISTORY", error: "Imported prior-period history invoices are read-only." },
        { status: 409 },
      );
    }

    const paidSum = (invoice.payments || []).reduce((s: number, p: any) => s + (Number(p.amount) || 0), 0);
    const isPostedOrPaid = ["paid", "partially_paid", "saved", "posted", "overdue"].includes(invoice.status) || paidSum > 0 || invoice.markedFullyPaid;

    if (isPostedOrPaid) {
      return NextResponse.json(
        {
          success: false,
          error: "Cannot delete an issued, posted, or paid invoice. Use credit note or void/cancellation workflows.",
          code: "FINANCIAL_INTEGRITY_VIOLATION",
        },
        { status: 409 }
      );
    }

    await (SalesInvoice as any).deleteOne({ _id: invoice._id, tenantId: session.user.tenantId });

    return NextResponse.json({ success: true, message: "Invoice deleted" });
  } catch (error: any) {
    console.error("Sales Invoice DELETE error:", error);
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}
