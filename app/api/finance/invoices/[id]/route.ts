import { lockResponse } from '@/lib/accounting/lockResponse';
import { NextResponse } from 'next/server';
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from '@/auth';
import connectDB from '@/lib/db';
import Invoice from '@/models/finance/Invoice';
import { logActivity } from '@/lib/logger';
import { PaymentValidationError, postInvoicePayment } from '@/lib/accounting/payments';
import {
  DOCUMENT_STATUS,
  PAYMENT_STATE,
  type DocumentStatus,
  type PaymentState,
  isValidTransition,
} from '@/lib/constants/statuses';
import { assertTransactionNotLocked, TransactionLockError, lockModuleForMoveType } from '@/lib/accounting/transactionLock';
import { FinancialTransactionError, reloadUnchanged, runFinancialTransaction } from '@/lib/accounting/financialTransaction';

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await auth();
    if (!session || (session.user.role !== 'admin' && session.user.role !== 'finance')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    await connectDB();

    const body = await req.json();
    const { id } = await params;
    const tenantIdCheck = requireTenantId(session);
    if (tenantIdCheck) return tenantIdCheck;
    const tenantId = (session.user as any).tenantId;

    let invoice = await Invoice.findOne({ _id: id, tenantId });

    if (!invoice) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }

    try {
      await assertTransactionNotLocked(tenantId, lockModuleForMoveType(invoice.moveType), invoice.invoiceDate);
      if (body.invoiceDate) {
        await assertTransactionNotLocked(tenantId, lockModuleForMoveType(invoice.moveType), body.invoiceDate);
      }
    } catch (lockError) {
      if (lockError instanceof TransactionLockError) {
        return NextResponse.json({ error: lockError.message }, { status: 403 });
      }
      throw lockError;
    }

    const paymentState = (body.paymentState ||
      (body.status === 'paid' ? PAYMENT_STATE.PAID : undefined)) as
      | PaymentState
      | undefined;
    const wantsPaymentPosting =
      paymentState === PAYMENT_STATE.PAID || body.paymentAmount !== undefined;

    // MA-4: vendor bills are edited, approved and posted through /api/finance/bills/[id] (PO gate, residual on
    // posting). Here a bill only takes a payment, which needs a posted bill and runs the same payment service.
    const isVendorBill = invoice.moveType === 'in_invoice';
    if (isVendorBill && !wantsPaymentPosting) {
      return NextResponse.json({ error: 'Edit vendor bills through /api/finance/bills/[id].' }, { status: 400 });
    }
    // MA-4: state changes follow the document workflow. This route has no posting path, so it never sets `posted`.
    const requestedState = body.state && body.state !== invoice.state ? (body.state as DocumentStatus) : undefined;
    if (requestedState && isVendorBill) {
      return NextResponse.json({ error: "Change a vendor bill's state through /api/finance/bills/[id]." }, { status: 400 });
    }
    if (requestedState === DOCUMENT_STATUS.POSTED) {
      return NextResponse.json({ error: 'Invoices cannot be posted through this route.' }, { status: 400 });
    }
    if (requestedState && !isValidTransition(invoice.state as DocumentStatus, requestedState)) {
      return NextResponse.json({ error: `Invalid state transition from ${invoice.state} to ${requestedState}` }, { status: 400 });
    }

    // C-20: the payment journal is dated by the payment date, not the invoice date checked above.
    if (wantsPaymentPosting) {
      try {
        await assertTransactionNotLocked(tenantId, lockModuleForMoveType(invoice.moveType), body.paidDate ? new Date(body.paidDate) : new Date());
      } catch (lockError) {
        if (lockError instanceof TransactionLockError) {
          return NextResponse.json({ error: lockError.message }, { status: 403 });
        }
        throw lockError;
      }
    }

    const applyHeader = (doc: typeof invoice) => {
      if (isVendorBill) return;
      if (requestedState) doc.state = requestedState;
      if (body.dueDate) doc.dueDate = new Date(body.dueDate);
      if (body.invoiceDate) doc.invoiceDate = new Date(body.invoiceDate);
    };

    if (wantsPaymentPosting) {
      // C-21 (D-14): payment journal and invoice balance commit together (lib/accounting/financialTransaction.ts).
      const validated = invoice;
      invoice = await runFinancialTransaction(async (tx) => {
        const doc = tx ? await reloadUnchanged(Invoice, { _id: id, tenantId }, validated, tx) : validated;
        applyHeader(doc);
        await postInvoicePayment({
          invoice: doc,
          tenantId,
          createdBy: session.user.id,
          amount:
            body.paymentAmount !== undefined
              ? Number(body.paymentAmount)
              : undefined,
          paymentDate: body.paidDate ? new Date(body.paidDate) : new Date(),
          paymentAccountId: body.paymentAccountId,
          reference: body.reference,
          paymentRate: body.paymentRate,
          tx,
        });
        await doc.save();
        return doc;
      });
      invoice.$session(null); // that session has ended; populate below runs without it
    } else {
      // MA-4: amountResidual, paymentState and paidDate change only through the payment branch above.
      applyHeader(invoice);
      await invoice.save();
    }
    await invoice.populate("partnerId", "header.name contact_details.email");

    await logActivity({
      activity: `Updated invoice ${invoice.name}`,
      details: `State: ${invoice.state}, Payment: ${invoice.paymentState}`,
      req
    });

    return NextResponse.json({ invoice });
  } catch (error: any) {
    const refused = lockResponse(error);
    if (refused) return refused;
    if (error instanceof PaymentValidationError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof FinancialTransactionError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error('Error updating invoice:', error);
    return NextResponse.json(
      { error: error.message || 'Internal server error' },
      { status: 500 },
    );
  }
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await auth();
    if (!session || (session.user.role !== 'admin' && session.user.role !== 'finance')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    await connectDB();

    const { id } = await params;
    const tenantIdCheck = requireTenantId(session);
    if (tenantIdCheck) return tenantIdCheck;
    const tenantId = (session.user as any).tenantId;

    const invoice = await Invoice.findOne({ _id: id, tenantId });

    if (!invoice) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    }

    if (invoice.moveType === 'in_invoice') {
      // MA-4: the bills route also refreshes the PO's billed quantities on delete.
      return NextResponse.json({ error: 'Delete vendor bills through /api/finance/bills/[id].' }, { status: 400 });
    }

    if (invoice.state !== DOCUMENT_STATUS.DRAFT) {
      return NextResponse.json(
        { error: 'Only draft invoices can be deleted' },
        { status: 400 },
      );
    }

    try {
      await assertTransactionNotLocked(tenantId, 'sales', invoice.invoiceDate);
    } catch (lockError) {
      if (lockError instanceof TransactionLockError) {
        return NextResponse.json({ error: lockError.message }, { status: 403 });
      }
      throw lockError;
    }

    await Invoice.deleteOne({ _id: id, tenantId });

    await logActivity({
      activity: `Deleted invoice ${invoice.name}`,
      details: `Invoice ID: ${invoice._id}`,
      req
    });

    return NextResponse.json({ message: 'Invoice deleted' });
  } catch (error) {
    console.error('Error deleting invoice:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
