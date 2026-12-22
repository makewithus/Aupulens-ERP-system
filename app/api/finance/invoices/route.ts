import Account from "@/models/finance/Account";
import Product from "@/models/inventory/Product";
import { rejectForeignRecords } from "@/lib/tenant/foreignCustomer";
import { rejectForeignCustomer } from "@/lib/tenant/foreignCustomer";
import { NextResponse } from "next/server";
import { Types } from "mongoose";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Invoice from "@/models/finance/Invoice";
import Customer from "@/models/sales/Customer";
import { logActivity } from "@/lib/logger";
import {
  DOCUMENT_STATUS,
  DOCUMENT_STATUS_VALUES,
  PAYMENT_STATE,
  PAYMENT_STATE_VALUES,
} from "@/lib/constants/statuses";
import { PaymentValidationError, resolveFxRate } from "@/lib/accounting/fxRate";
import { assertTransactionNotLocked, TransactionLockError } from "@/lib/accounting/transactionLock";
import { safeEmitEvent } from "@/lib/aiRuntime/runtime/safeEmit";

function serializeInvoice(invoice: any) {
  const partner = invoice.partnerId;
  const isOverdue =
    invoice.paymentState !== PAYMENT_STATE.PAID &&
    invoice.state === DOCUMENT_STATUS.POSTED &&
    invoice.dueDate &&
    new Date(invoice.dueDate).getTime() < Date.now();
  const paymentStatus =
    invoice.paymentState === PAYMENT_STATE.PAID
      ? "paid"
      : invoice.paymentState === PAYMENT_STATE.OVERDUE || isOverdue
        ? "overdue"
        : invoice.state === DOCUMENT_STATUS.POSTED
          ? "sent"
          : invoice.state;

  return {
    ...invoice,
    invoiceNumber: invoice.name,
    customerName: partner?.header?.name || "Unknown Customer",
    customerEmail: partner?.contact_details?.email || "",
    total: Number(invoice.amountTotal) || 0,
    currency: invoice.currencyId || "INR",
    status: paymentStatus,
    issueDate: invoice.invoiceDate,
  };
}

export async function GET(req: Request) {
  try {
    const session = await auth();
    if (
      !session ||
      (session.user.role !== "admin" && session.user.role !== "finance")
    ) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;

    await connectDB();

    const { searchParams } = new URL(req.url);
    const state = searchParams.get("state") || searchParams.get("status");
    const partnerId = searchParams.get("partnerId") || searchParams.get("customerId");
    const page = parseInt(searchParams.get("page") || "1");
    const limit = parseInt(searchParams.get("limit") || "50");

    const query: Record<string, unknown> = {
      tenantId,
      moveType: "out_invoice",
    };
    if (state === "sent") {
      query.state = DOCUMENT_STATUS.POSTED;
      query.paymentState = { $ne: PAYMENT_STATE.PAID };
    } else if (state === "paid" || state === "overdue") {
      if (state === "paid") {
        query.paymentState = PAYMENT_STATE.PAID;
      } else {
        query.state = DOCUMENT_STATUS.POSTED;
        query.paymentState = { $ne: PAYMENT_STATE.PAID };
        query.dueDate = { $lt: new Date() };
      }
    } else if (state && PAYMENT_STATE_VALUES.includes(state as any)) {
      query.paymentState = state;
    } else if (state && DOCUMENT_STATUS_VALUES.includes(state as any)) {
      query.state = state;
    }
    if (partnerId) query.partnerId = partnerId;

    const total = await Invoice.countDocuments(query);
    const invoices = await Invoice.find(query)
      .sort({ invoiceDate: -1, createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate("partnerId", "header.name contact_details.email")
      .populate("createdBy", "name email")
      .lean();

    return NextResponse.json({
      invoices: invoices.map(serializeInvoice),
      pagination: {
        total,
        page,
        limit,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error("Error fetching invoices:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}

export async function POST(req: Request) {
  try {
    const session = await auth();
    if (
      !session ||
      (session.user.role !== "admin" && session.user.role !== "finance")
    ) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const tenantIdCheck = requireTenantId(session);
    if (tenantIdCheck) return tenantIdCheck;
    const tenantId = (session.user as any).tenantId;

    await connectDB();

    const body = await req.json();

    let partnerId = body.partnerId;
    const foreignPartner = await rejectForeignCustomer(partnerId, tenantId);
    if (foreignPartner) return foreignPartner;
    const lines: any[] = body.invoiceLines ?? [];
    const foreignRef = await rejectForeignRecords([
      [Account, [...lines.map((l) => l.accountId), body.receivableAccountId]],
      [Product, lines.map((l) => l.productId)],
    ], tenantId);
    if (foreignRef) return foreignRef;
    if (!partnerId && (body.customerName || body.customerEmail)) {
      const customerName = body.customerName || body.customerEmail;
      const customerEmail = body.customerEmail || undefined;
      let customer = customerEmail
        ? await Customer.findOne({
            tenantId,
            "contact_details.email": customerEmail.toLowerCase(),
          })
        : null;

      if (!customer) {
        customer = await Customer.create({
          tenantId,
          header: {
            name: customerName,
            is_company: false,
          },
          contact_details: {
            email: customerEmail,
          },
          createdBy: session.user.id,
        });
      }

      partnerId = customer._id;
    }

    if (!partnerId || !body.dueDate) {
      return NextResponse.json(
        { error: "Customer and due date are required" },
        { status: 400 },
      );
    }

    // DEF-INV-ZERO-QTY: a given quantity must be positive (an omitted one keeps the schema default of 1).
    const badQuantity = (l: any) => l?.quantity != null && l.quantity !== "" && !(Number(l.quantity) > 0);
    if ([].concat(body.invoiceLines ?? [], body.items ?? []).some(badQuantity)) {
      return NextResponse.json({ error: "Quantity must be greater than zero" }, { status: 400 });
    }

    const invoiceLines = body.invoiceLines?.length
      ? body.invoiceLines
      : (body.items || []).map((item: any) => ({
          name: item.description || "Invoice line",
          quantity: Number(item.quantity) || 1,
          priceUnit: Number(item.rate) || 0,
          priceSubtotal: Number(item.amount) || 0,
          taxIds: [],
        }));

    const amountUntaxed = Number(body.amountUntaxed ?? body.subtotal) || 0;
    const amountTax = Number(body.amountTax ?? body.taxAmount) || 0;
    const amountTotal =
      Number(body.amountTotal ?? body.total) || amountUntaxed + amountTax;

    try {
      await assertTransactionNotLocked(tenantId, "sales", body.invoiceDate);
    } catch (lockError) {
      if (lockError instanceof TransactionLockError) {
        return NextResponse.json({ error: lockError.message }, { status: 403 });
      }
      throw lockError;
    }

    const fx = await resolveFxRate(tenantId, body.currencyId, body.exchangeRate);
    // C-25: {tenantId, name} is unique, so a draft is named after its own id; client names and numbers are ignored.
    const _id = new Types.ObjectId();
    const invoice = await Invoice.create({
      _id,
      name: `DRAFT-${_id}`,
      partnerId,
      invoiceDate: body.invoiceDate ? new Date(body.invoiceDate) : new Date(),
      dueDate: new Date(body.dueDate),
      // MA-4: a new invoice is an unpaid draft; state, residual and payment state are never taken from the client.
      state: DOCUMENT_STATUS.DRAFT,
      moveType: "out_invoice",
      invoiceLines,
      ...fx,
      receivableAccountId: body.receivableAccountId,
      sourceDocument: body.sourceDocument,
      sourceId: body.sourceId,
      amountUntaxed,
      amountTax,
      amountTotal,
      amountResidual: amountTotal,
      paymentState: PAYMENT_STATE.NOT_PAID,
      tenantId,
      createdBy: session.user.id,
    });

    await logActivity({
      activity: `Created invoice ${invoice.name}`,
      details: `Amount: ${invoice.amountTotal} ${invoice.currencyId}, Due: ${invoice.dueDate.toISOString()}`,
      req,
    });

    // Additive (docs/ai/BRIEF-02-BATCH-A.md B.2) — never throws back into this route.
    await safeEmitEvent(tenantId, "invoice.created", {
      invoiceId: String(invoice._id),
      moveType: invoice.moveType,
      actingUserId: session.user.id,
    });

    return NextResponse.json({ invoice }, { status: 201 });
  } catch (error) {
    if (error instanceof PaymentValidationError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error("Error creating invoice:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}
