import Account from "@/models/finance/Account";
import Customer from "@/models/sales/Customer";
import { rejectForeignRecords } from "@/lib/tenant/foreignCustomer";
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Payment from "@/models/sales/Payment";
import SalesView from "@/models/sales/SalesView";
import { generatePaymentNumber } from "@/lib/sales/paymentNumbering";
import { validateAllocations, validateAllocationAmounts, applyAllocationsToInvoices } from "@/lib/sales/paymentAllocation";
import { postCustomerPaymentJournal } from "@/lib/accounting/payments";
import { buildMongoFilterFromCriteria } from "@/lib/sales/paymentViews";
import { resolveSpecialFilter } from "@/lib/sales/paymentViews.server";
import { PAYMENT_STATUS, PAYMENT_TYPE, SALES_INVOICE_STATUS } from "@/lib/constants/statuses";
import "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import JournalEntry from "@/models/finance/JournalEntry";
import "@/models/finance/Account";

export async function GET(request: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.tenantId) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    await connectDB();
    const tenantId = session.user.tenantId;
    const { searchParams } = new URL(request.url);

    const page = parseInt(searchParams.get("page") || "1", 10);
    const limit = parseInt(searchParams.get("limit") || "100", 10);
    const skip = (page - 1) * limit;
    const sortField = searchParams.get("sortField") || "createdAt";
    const sortDir = searchParams.get("sortDir") === "asc" ? 1 : -1;
    const viewId = searchParams.get("viewId");
    const search = searchParams.get("search")?.trim();

    let query: Record<string, any> = { tenantId };

    if (viewId) {
      const view = await SalesView.findOne({ _id: viewId, tenantId, entityType: "payments" }).lean();
      if (view) {
        query = (view as any).specialFilter
          ? { ...query, ...(await resolveSpecialFilter((view as any).specialFilter)) }
          : { ...query, ...buildMongoFilterFromCriteria((view as any).criteria) };
      }
    }

    if (search) {
      const words = search.trim().split(/\s+/).map(w => w.replace(/[.*+?^\$\{\}()|[\]\\]/g, "\\$&"));
      query.$and = words.map(word => ({
        $or: [
          { "paymentNumber": { $regex: word, $options: "i" } },
          { "reference": { $regex: word, $options: "i" } }
        ]
      }));
    }

    // AI-native "redirect with filters" support — additive: omitting these
    // params leaves every existing caller's behavior unchanged.
    const status = searchParams.get("status");
    if (status && status !== "all") query.status = status;

    const customerId = searchParams.get("customerId");
    if (customerId) query.customerId = customerId;

    const dateFrom = searchParams.get("dateFrom");
    const dateTo = searchParams.get("dateTo");
    if (dateFrom || dateTo) {
      query.paymentDate = {};
      if (dateFrom && !isNaN(Date.parse(dateFrom))) query.paymentDate.$gte = new Date(dateFrom);
      if (dateTo && !isNaN(Date.parse(dateTo))) {
        const end = new Date(dateTo);
        end.setHours(23, 59, 59, 999);
        query.paymentDate.$lte = end;
      }
      if (Object.keys(query.paymentDate).length === 0) delete query.paymentDate;
    }
    const amountMin = searchParams.get("amountMin");
    const amountMax = searchParams.get("amountMax");
    if (amountMin || amountMax) {
      query.amountReceived = {};
      if (amountMin && !isNaN(Number(amountMin))) query.amountReceived.$gte = Number(amountMin);
      if (amountMax && !isNaN(Number(amountMax))) query.amountReceived.$lte = Number(amountMax);
      if (Object.keys(query.amountReceived).length === 0) delete query.amountReceived;
    }

    const [total, payments] = await Promise.all([
      Payment.countDocuments(query),
      (Payment as any)
        .find(query)
        .populate("customerId", "header contact_details")
        .populate("allocations.invoiceId", "number")
        .sort({ [sortField]: sortDir })
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);

    return NextResponse.json({ success: true, data: payments, total, page, totalPages: Math.ceil(total / limit) });
  } catch (error: any) {
    console.error("Payments GET error:", error);
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.tenantId) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    await connectDB();
    const tenantId = session.user.tenantId;
    const body = await request.json();

    const foreignRef = await rejectForeignRecords([[Customer, [body.customerId]], [Account, [body.depositToAccountId, body.tdsAccountId]]], tenantId);
    if (foreignRef) return foreignRef;
    if (!body.customerId) {
      return NextResponse.json({ success: false, message: "Customer is required" }, { status: 400 });
    }
    const amountReceived = Number(body.amountReceived);
    if (!amountReceived || amountReceived <= 0) {
      return NextResponse.json({ success: false, message: "Amount received must be greater than 0" }, { status: 400 });
    }
    if (!body.depositToAccountId) {
      return NextResponse.json({ success: false, message: "Deposit To account is required" }, { status: 400 });
    }

    const bankCharges = Number(body.bankCharges) || 0;
    const tdsAmount = body.taxDeducted ? Number(body.tdsAmount) || 0 : 0;
    const allocations: { invoiceId: string; amount: number }[] = (body.allocations || []).filter(
      (a: any) => a.invoiceId && Number(a.amount) > 0,
    );

    let unusedAmount: number;
    try {
      unusedAmount = validateAllocations(allocations, amountReceived, bankCharges, tdsAmount);
    } catch (e: any) {
      return NextResponse.json({ success: false, message: e.message }, { status: 400 });
    }

    let targetInvoices: { _id: any; number: string; status: string }[] = [];
    if (allocations.length) {
      // Draft/cancelled invoices are excluded from the real Record Payment
      // form's invoice picker (it queries status=unpaid, i.e. saved/overdue/
      // partially_paid) — reject them here too so a direct API call can't
      // silently create a "paid" payment that has no visible effect, since
      // resolveInvoiceStatus deliberately never auto-transitions a
      // draft/cancelled invoice off that status.
      const invoiceIds = allocations.map((a) => a.invoiceId);
      targetInvoices = await (SalesInvoice as any)
        .find({ _id: { $in: invoiceIds }, tenantId, customerId: body.customerId })
        .select("_id number status totalAmount payments taxes")
        .lean();
      if (new Set(invoiceIds).size !== invoiceIds.length || targetInvoices.length !== invoiceIds.length) {
        return NextResponse.json({ success: false, message: "Select each invoice once and only for this customer." }, { status: 400 });
      }
      if (tdsAmount > 0 && targetInvoices.some((inv: any) => Number(inv.taxes?.tds) > 0)) {
        return NextResponse.json({ success: false, message: "TDS is already recorded on an allocated invoice. Record its net balance without additional TDS." }, { status: 400 });
      }
      const blocked = targetInvoices.find(
        (inv: any) => inv.status === SALES_INVOICE_STATUS.DRAFT || inv.status === SALES_INVOICE_STATUS.CANCELLED,
      );
      if (blocked) {
        return NextResponse.json(
          { success: false, message: `Invoice ${blocked.number} is ${blocked.status} and cannot receive a payment.` },
          { status: 400 },
        );
      }
      try {
        validateAllocationAmounts(allocations, targetInvoices as any);
      } catch (e: any) {
        return NextResponse.json({ success: false, message: e.message }, { status: 400 });
      }
    }

    let paymentNumber = body.paymentNumber;
    if (!paymentNumber) {
      const generated = await generatePaymentNumber(tenantId, body.prefix);
      paymentNumber = generated.number;
    }

    const status = body.status === PAYMENT_STATUS.PAID ? PAYMENT_STATUS.PAID : PAYMENT_STATUS.DRAFT;

    const payment = await Payment.create({
      tenantId,
      customerId: body.customerId,
      paymentNumber,
      paymentDate: body.paymentDate ? new Date(body.paymentDate) : new Date(),
      amountReceived,
      bankCharges,
      mode: body.mode || "Cash",
      depositToAccountId: body.depositToAccountId,
      reference: body.reference,
      taxDeducted: !!body.taxDeducted,
      tdsAccountId: body.taxDeducted ? body.tdsAccountId : undefined,
      tdsAmount,
      allocations,
      unusedAmount,
      status,
      paymentType: PAYMENT_TYPE.INVOICE_PAYMENT,
      notes: body.notes,
      customFieldValues: body.customFieldValues || {},
      createdBy: session.user.id,
    });

    if (status === PAYMENT_STATUS.PAID) {
      // The whole sequence — GL posting, then applying allocations to each
      // invoice — must be all-or-nothing. It previously wasn't: only the GL
      // posting step was guarded, so a failure while saving an invoice (e.g.
      // a Mongoose validation error on a stale/legacy document) left an
      // already-committed "paid" Payment with a posted journal entry, but no
      // invoice ever actually marked paid — the exact "payment posts but
      // invoice still shows overdue" bug. On any failure here, roll back
      // both the Payment doc and any journal entries it posted.
      const allocatedTotal = allocations.reduce((acc: number, a) => acc + (Number(a.amount) || 0), 0);
      try {
        await postCustomerPaymentJournal({
          payment,
          tenantId,
          createdBy: session.user.id,
          current: { allocatedTotal, unusedAmount, bankCharges, tdsAmount },
          invoiceNumbers: targetInvoices.map((inv) => inv.number),
        });
        await payment.save();

        if (allocations.length) {
          await applyAllocationsToInvoices({
            tenantId,
            paymentId: String(payment._id),
            paymentNumber,
            paymentDate: payment.paymentDate,
            mode: payment.mode,
            allocations,
          });
        }
      } catch (postingError: any) {
        if (payment.journalEntryIds?.length) {
          await JournalEntry.deleteMany({ _id: { $in: payment.journalEntryIds }, tenantId });
        }
        await Payment.deleteOne({ _id: payment._id });
        return NextResponse.json({ success: false, message: postingError.message }, { status: 400 });
      }
    }

    return NextResponse.json({ success: true, data: payment }, { status: 201 });
  } catch (error: any) {
    if (error?.code === 11000) {
      return NextResponse.json(
        { success: false, message: "That payment number is already in use. Please choose another." },
        { status: 409 },
      );
    }
    console.error("Payments POST error:", error);
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}
