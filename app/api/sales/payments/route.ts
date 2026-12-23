import { closedYearResponse } from "@/lib/accounting/lockResponse";
import Account from "@/models/finance/Account";
import Customer from "@/models/sales/Customer";
import { rejectForeignRecords } from "@/lib/tenant/foreignCustomer";
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import Payment from "@/models/sales/Payment";
import SalesView from "@/models/sales/SalesView";
import { generatePaymentNumber } from "@/lib/sales/paymentNumbering";
import { validateAllocations, validateAllocationAmounts, applyAllocationsToInvoices, receiptFx } from "@/lib/sales/paymentAllocation";
import { postCustomerPaymentJournal } from "@/lib/accounting/payments";
import { reversePostedJournals } from "@/lib/accounting/posting";
import { runFinancialTransaction, FinancialTransactionError } from "@/lib/accounting/financialTransaction";
import mongoose from "mongoose";
import { buildMongoFilterFromCriteria } from "@/lib/sales/paymentViews";
import { resolveSpecialFilter } from "@/lib/sales/paymentViews.server";
import { PAYMENT_STATUS, PAYMENT_TYPE, SALES_INVOICE_STATUS } from "@/lib/constants/statuses";
import "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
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

    // Draft/cancelled invoices are excluded from the real Record Payment
    // form's invoice picker (it queries status=unpaid, i.e. saved/overdue/
    // partially_paid) — reject them here too so a direct API call can't
    // silently create a "paid" payment that has no visible effect, since
    // resolveInvoiceStatus deliberately never auto-transitions a
    // draft/cancelled invoice off that status.
    // C-46: run once up front and again inside the payment transaction, against the invoices it then writes.
    const invoiceIds = allocations.map((a) => a.invoiceId);
    const loadAndCheckInvoices = async (session: mongoose.ClientSession | null = null) => {
      const invoices: any[] = !allocations.length ? [] : await (SalesInvoice as any)
        .find({ _id: { $in: invoiceIds }, tenantId, customerId: body.customerId }, null, { session })
        .select("_id number status totalAmount payments taxes currencyId exchangeRate")
        .lean();
      if (new Set(invoiceIds).size !== invoiceIds.length || invoices.length !== invoiceIds.length) {
        return { invoices, problem: "Select each invoice once and only for this customer." };
      }
      if (tdsAmount > 0 && invoices.some((inv: any) => Number(inv.taxes?.tds) > 0)) {
        return { invoices, problem: "TDS is already recorded on an allocated invoice. Record its net balance without additional TDS." };
      }
      const blocked = invoices.find(
        (inv: any) => inv.status === SALES_INVOICE_STATUS.DRAFT || inv.status === SALES_INVOICE_STATUS.CANCELLED,
      );
      if (blocked) return { invoices, problem: `Invoice ${blocked.number} is ${blocked.status} and cannot receive a payment.` };
      try {
        validateAllocationAmounts(allocations, invoices);
        // COR-18: one currency per payment, at the bank's rate; a foreign receipt without a usable rate is refused.
        return { invoices, problem: null, fx: await receiptFx({ tenantId, invoices, allocations, currencyId: body.currencyId, exchangeRate: body.exchangeRate }) };
      } catch (e: any) {
        return { invoices, problem: e.message as string };
      }
    };
    const precheck = await loadAndCheckInvoices();
    if (precheck.problem) {
      return NextResponse.json({ success: false, message: precheck.problem }, { status: 400 });
    }

    let paymentNumber = body.paymentNumber;
    if (!paymentNumber) {
      const generated = await generatePaymentNumber(tenantId, body.prefix);
      paymentNumber = generated.number;
    }

    const status = body.status === PAYMENT_STATUS.PAID ? PAYMENT_STATUS.PAID : PAYMENT_STATUS.DRAFT;

    const fields = {
      tenantId,
      customerId: body.customerId,
      paymentNumber,
      paymentDate: body.paymentDate ? new Date(body.paymentDate) : new Date(),
      currencyId: precheck.fx!.currencyId,
      exchangeRate: precheck.fx!.exchangeRate,
      amountReceived,
      bankCharges,
      mode: body.mode || "Cash",
      depositToAccountId: body.depositToAccountId,
      reference: body.reference,
      chequeNumber: typeof body.chequeNumber === "string" && body.chequeNumber.trim() ? body.chequeNumber.trim() : undefined,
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
    };

    if (status !== PAYMENT_STATUS.PAID) {
      const payment = await Payment.create(fields);
      return NextResponse.json({ success: true, data: payment }, { status: 201 });
    }

    // The whole sequence — Payment, GL posting, then applying allocations to
    // each invoice — must be all-or-nothing (a failure while saving an invoice
    // used to leave a "paid" Payment with a posted journal but no invoice
    // marked paid). C-46: it runs as one transaction that re-reads and
    // re-validates the invoices it writes, so two concurrent payments can't
    // both pass against the same outstanding balance: the second one
    // write-conflicts, is retried, sees the first and is refused.
    const allocatedTotal = allocations.reduce((acc: number, a) => acc + (Number(a.amount) || 0), 0);
    let created: any = null;
    let transactional = false;
    try {
      const payment = await runFinancialTransaction(async (tx) => {
        transactional = !!tx;
        const { invoices, problem, fx } = await loadAndCheckInvoices(tx?.session ?? null);
        if (problem || !fx) throw new FinancialTransactionError(problem ?? "The invoices could not be checked.", 400);
        const doc = { ...fields, currencyId: fx.currencyId, exchangeRate: fx.exchangeRate };
        const payment = tx ? (await Payment.create([doc], { session: tx.session }))[0] : await Payment.create(doc);
        created = payment;
        await postCustomerPaymentJournal({
          payment,
          tenantId,
          createdBy: session.user.id,
          current: {
            allocatedTotal,
            unusedAmount,
            bankCharges,
            tdsAmount,
            ...fx.snapshot,
          },
          invoiceNumbers: invoices.map((inv) => inv.number),
          tx,
        });
        await payment.save(tx ? { session: tx.session } : {});
        if (allocations.length) {
          await applyAllocationsToInvoices({
            tenantId,
            paymentId: String(payment._id),
            paymentNumber,
            paymentDate: payment.paymentDate,
            mode: payment.mode,
            allocations,
            tx,
          });
        }
        return payment;
      });
      if (transactional) payment.$session(null); // the session ended with the transaction
      return NextResponse.json({ success: true, data: payment }, { status: 201 });
    } catch (postingError: any) {
      // shortcut: standalone dev mongod has no transactions; undo by hand there (production refuses with 503 instead).
      if (!transactional && created) {
        if (created.journalEntryIds?.length) {
          await reversePostedJournals(tenantId, created.journalEntryIds, {
            ref: `Rollback failed payment ${created.paymentNumber || created._id}`,
            createdBy: session.user.id,
          });
        }
        await Payment.deleteOne({ _id: created._id, tenantId });
      }
      if (postingError?.code === 11000 && postingError?.keyPattern?.paymentNumber) throw postingError;
      const closed = closedYearResponse(postingError);
      if (closed) return closed;
      const httpStatus = postingError instanceof FinancialTransactionError ? postingError.status : 400;
      return NextResponse.json({ success: false, message: postingError.message }, { status: httpStatus });
    }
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
