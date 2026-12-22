export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { Types } from "mongoose";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Invoice from "@/models/finance/Invoice";
import Account from "@/models/finance/Account";
import Product from "@/models/inventory/Product";
import { DOCUMENT_STATUS, PAYMENT_STATE } from "@/lib/constants/statuses";
import { ownTenantIds, rejectForeignCustomer, rejectForeignRecords } from "@/lib/tenant/foreignCustomer";
import { PaymentValidationError, resolveFxRate } from "@/lib/accounting/fxRate";
import { assertTransactionNotLocked, TransactionLockError } from "@/lib/accounting/transactionLock";

// D-03b: no middleware role gate covers /api/accounting, so the handlers restrict themselves to finance.
const ROLES = ["finance", "admin", "master-admin"];

export async function GET(req: NextRequest) {
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (!ROLES.includes(session.user.role as string)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    await connectDB();
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = session.user.tenantId;

    // D3: an older record may hold another workspace's partner id; never populate it.
    const invoices = await Invoice.find({ tenantId })
      .populate({ path: "partnerId", match: { tenantId: { $in: ownTenantIds(tenantId) } } })
      .sort({ createdAt: -1 })
      .lean();

    return NextResponse.json({ items: invoices });
  } catch (error: any) {
    console.error("Error fetching invoices:", error);
    return NextResponse.json(
      { error: "Internal Server Error" },
      { status: 500 },
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (!ROLES.includes(session.user.role as string)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const body = await req.json();

    if (!body.partnerId) {
      return NextResponse.json(
        { error: "Customer (partnerId) is required" },
        { status: 400 },
      );
    }

    await connectDB();
    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = session.user.tenantId;

    // D-03b: only the fields the bills page's "Generate invoice from bill" sends; accounting state is server-owned.
    const invoiceLines = (Array.isArray(body.invoiceLines) ? body.invoiceLines : []).map((line: any) => ({
      productId: line?.productId,
      name: line?.name,
      quantity: line?.quantity,
      priceUnit: line?.priceUnit,
      priceSubtotal: line?.priceSubtotal,
      accountId: line?.accountId,
    }));

    // DEF-INV-ZERO-QTY: a given quantity must be positive (an omitted one keeps the schema default of 1).
    if (invoiceLines.some((l: any) => l.quantity != null && l.quantity !== "" && !(Number(l.quantity) > 0))) {
      return NextResponse.json({ error: "Quantity must be greater than zero" }, { status: 400 });
    }

    const foreignPartner = await rejectForeignCustomer(body.partnerId, tenantId);
    if (foreignPartner) return foreignPartner;
    const foreignRef = await rejectForeignRecords([
      [Account, [...invoiceLines.map((l: any) => l.accountId), body.receivableAccountId]],
      [Product, invoiceLines.map((l: any) => l.productId)],
    ], tenantId);
    if (foreignRef) return foreignRef;

    const invoiceDate = body.invoiceDate || new Date(); // the schema default, so the lock sees the date that is saved

    try {
      await assertTransactionNotLocked(tenantId, "sales", invoiceDate);
    } catch (lockError) {
      if (lockError instanceof TransactionLockError) {
        return NextResponse.json({ error: lockError.message }, { status: 403 });
      }
      throw lockError;
    }

    const amountTotal = Number(body.amountTotal) || 0;
    const fx = await resolveFxRate(tenantId, body.currencyId, body.exchangeRate);
    // C-25: {tenantId, name} is unique, so a draft is named after its own id; client names and numbers are ignored.
    const _id = new Types.ObjectId();
    const newInvoice = new Invoice({
      _id,
      partnerId: body.partnerId,
      invoiceDate,
      dueDate: body.dueDate,
      invoiceLines,
      ...fx,
      amountUntaxed: body.amountUntaxed,
      amountTax: body.amountTax,
      amountTotal,
      sourceDocument: body.sourceDocument,
      receivableAccountId: body.receivableAccountId,
      tenantId,
      createdBy: session.user.id,
      name: `DRAFT-${_id}`,
      moveType: "out_invoice",
      state: DOCUMENT_STATUS.DRAFT,
      amountResidual: amountTotal,
      paymentState: PAYMENT_STATE.NOT_PAID,
    });

    await newInvoice.save();

    return NextResponse.json(newInvoice, { status: 201 });
  } catch (error: any) {
    if (error instanceof PaymentValidationError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error("Error creating invoice:", error);
    return NextResponse.json(
      { error: error.message || "Internal Server Error" },
      { status: 500 },
    );
  }
}
