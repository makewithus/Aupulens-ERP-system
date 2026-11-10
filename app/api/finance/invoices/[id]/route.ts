import { NextResponse } from 'next/server';
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from '@/auth';
import connectDB from '@/lib/db';
import Invoice from '@/models/finance/Invoice';
import { logActivity } from '@/lib/logger';
import { postInvoicePayment } from '@/lib/accounting/payments';
import {
  DOCUMENT_STATUS,
  PAYMENT_STATE,
  type DocumentStatus,
  type PaymentState,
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
      await assertTransactionNotLocked(tenantId, 'sales', invoice.invoiceDate);
      if (body.invoiceDate) {
        await assertTransactionNotLocked(tenantId, 'sales', body.invoiceDate);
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
      if (body.state) doc.state = body.state as DocumentStatus;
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
          tx,
        });
        await doc.save();
        return doc;
      });
      invoice.$session(null); // that session has ended; populate below runs without it
    } else {
      applyHeader(invoice);
      if (paymentState) invoice.paymentState = paymentState;
      if (body.paidDate) invoice.paidDate = new Date(body.paidDate);
      if (body.amountResidual !== undefined) {
        invoice.amountResidual = Number(body.amountResidual);
      }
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
