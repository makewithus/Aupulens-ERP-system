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
import { OPEN_SALES_INVOICE, ageingDueFilter } from "@/lib/analytics/metrics/ageing";
import { computeInvoiceTotals } from "@/lib/sales/invoiceMath";
import { generateInvoiceNumber } from "@/lib/sales/invoiceNumbering";
import { resolveInvoiceStatus } from "@/lib/sales/invoiceStatus";
import { SALES_INVOICE_STATUS } from "@/lib/constants/statuses";
import Organization from "@/models/admin/Organization";
import { PaymentValidationError, normalizeCurrency, resolveFxRate } from "@/lib/accounting/fxRate";
import { postSalesInvoiceJournal } from "@/lib/accounting/salesInvoicePosting";
import { settleInvoiceShortfallWithSystemPayment } from "@/lib/sales/paymentAllocation";
import { advanceSaleOrderOnInvoicePaid } from "@/lib/sales/q2cSync";
import { FinancialTransactionError, runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { applyNewSplitPayments, depositAccountError, paidTotal, parseNewPayments, retryOnDuplicateJournalName } from "@/lib/sales/invoiceSplitPayments";
import "@/models/sales/Customer"; // side-effect import: registers "Customer" for .populate("customerId") below (a bound `import X from` here gets tree-shaken by Next's bundler since X is otherwise unused)
import { validateInvoiceTaxRequirements } from "@/lib/tax/invoiceValidation";

const REVENUE_RECOGNIZED_STATUSES = new Set([
  SALES_INVOICE_STATUS.SAVED,
  SALES_INVOICE_STATUS.PARTIALLY_PAID,
  SALES_INVOICE_STATUS.PAID,
  SALES_INVOICE_STATUS.OVERDUE,
]);

export async function GET(request: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.tenantId) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    await connectDB();
    const { searchParams } = new URL(request.url);
    const page = parseInt(searchParams.get("page") || "1", 10);
    const limit = parseInt(searchParams.get("limit") || "25", 10);
    const skip = (page - 1) * limit;

    const query: any = { tenantId: session.user.tenantId };

    const search = searchParams.get("search");
    if (search) {
      const words = search.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      query.$and = words.map(word => ({
        $or: [
          { number: { $regex: word, $options: "i" } }
        ]
      }));
    }

    const status = searchParams.get("status");
    if (status === "unpaid") {
      // Any invoice with a real outstanding balance — used by the Payments
      // form's "pick invoices to pay" picker. A plain `status: "saved"`
      // filter here previously hid overdue and partially-paid invoices
      // (both still have dues) from the picker entirely.
      query.status = {
        $in: [SALES_INVOICE_STATUS.SAVED, SALES_INVOICE_STATUS.OVERDUE, SALES_INVOICE_STATUS.PARTIALLY_PAID],
      };
    } else if (status === "overdue") {
      const now = new Date();
      query.$or = [
        { status: SALES_INVOICE_STATUS.OVERDUE },
        {
          status: { $in: [SALES_INVOICE_STATUS.SAVED, SALES_INVOICE_STATUS.PARTIALLY_PAID] },
          dueDate: { $lt: now },
          markedFullyPaid: { $ne: true },
        },
      ];
    } else if (status && status !== "all") {
      query.status = status;
    }

    // CH-07: a click on an ageing bucket lists that bucket's open invoices (due date in IST days).
    const ageing = searchParams.get("ageing");
    if (ageing) {
      const due = ageingDueFilter(ageing);
      if (!due) return NextResponse.json({ success: false, message: "Unknown ageing bucket" }, { status: 400 });
      Object.assign(query, OPEN_SALES_INVOICE, due);
    }

    const customerId = searchParams.get("customerId");
    if (customerId) {
      query.customerId = customerId;
    }

    // AI-native "redirect with filters" support (lib/ai/memoryFlow.ts) — a
    // date range on invoiceDate. Additive: omitting these params leaves every
    // existing caller's behavior unchanged.
    const dateFrom = searchParams.get("dateFrom");
    const dateTo = searchParams.get("dateTo");
    if (dateFrom || dateTo) {
      query.invoiceDate = {};
      if (dateFrom && !isNaN(Date.parse(dateFrom))) query.invoiceDate.$gte = new Date(dateFrom);
      if (dateTo && !isNaN(Date.parse(dateTo))) {
        const end = new Date(dateTo);
        end.setHours(23, 59, 59, 999);
        query.invoiceDate.$lte = end;
      }
      if (Object.keys(query.invoiceDate).length === 0) delete query.invoiceDate;
    }

    // AI-native "redirect with filters" support — an amount range on
    // totalAmount ("invoices above 50000"). Additive: omitting these params
    // leaves every existing caller's behavior unchanged.
    const amountMin = searchParams.get("amountMin");
    const amountMax = searchParams.get("amountMax");
    if (amountMin || amountMax) {
      query.totalAmount = {};
      if (amountMin && !isNaN(Number(amountMin))) query.totalAmount.$gte = Number(amountMin);
      if (amountMax && !isNaN(Number(amountMax))) query.totalAmount.$lte = Number(amountMax);
      if (Object.keys(query.totalAmount).length === 0) delete query.totalAmount;
    }

    const [total, invoices] = await Promise.all([
      SalesInvoice.countDocuments(query),
      (SalesInvoice as any)
        .find(query)
        .populate("customerId", "header contact_details")
        .sort({ invoiceDate: -1, createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);

    const enriched = invoices.map((inv: any) => ({
      ...inv,
      status: resolveInvoiceStatus({
        requestedStatus: inv.status,
        totalAmount: inv.totalAmount,
        payments: inv.payments,
        markedFullyPaid: inv.markedFullyPaid,
        dueDate: inv.dueDate,
      }),
    }));

    return NextResponse.json({
      success: true,
      data: enriched,
      total,
      page,
      totalPages: Math.ceil(total / limit),
    });
  } catch (error: any) {
    console.error("Sales Invoices GET error:", error);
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
    for (const key of ["tenantId", "createdBy", "postedSnapshot", "journalEntryIds", "sourceQuoteId", "_id"]) delete body[key];
    // MA-1: payment rows are server-owned. A new invoice starts with none; payments entered on the form arrive as
    // `newPayments` and each becomes a real Payment with its receipt journal.
    const parsedPayments = parseNewPayments(body.newPayments);
    delete body.payments;
    delete body.newPayments;
    if ("error" in parsedPayments) return NextResponse.json({ success: false, message: parsedPayments.error }, { status: 400 });
    const newPayments = parsedPayments.rows;
    const foreignRef = await rejectForeignRecords([[Customer, [body.customerId]], [BankAccount, [body.bankAccountId]], [Product, (body.lineItems ?? []).map((l: any) => l.itemId)], [SalesInvoice, [body.originalInvoiceId]]], tenantId);
    if (foreignRef) return foreignRef;
    const isCreditNote = body.isCreditNote === true;
    let fxSource = { currencyId: body.currencyId || body.currency, exchangeRate: body.exchangeRate };
    body.isCreditNote = isCreditNote;
    if (isCreditNote) {
      if (newPayments.length || body.markedFullyPaid) {
        return NextResponse.json({ success: false, message: "Credit notes reduce Accounts Receivable directly and cannot include payments." }, { status: 400 });
      }
      if (body.originalInvoiceId) {
        const orig = await SalesInvoice.findOne({ _id: body.originalInvoiceId, tenantId }).select("isCreditNote currencyId exchangeRate").lean();
        if (!orig) return NextResponse.json({ success: false, message: "Original invoice not found." }, { status: 404 });
        if (orig.isCreditNote) return NextResponse.json({ success: false, message: "A credit note cannot reference another credit note." }, { status: 400 });
        // COR-18: it reverses the invoice, so it carries the invoice's currency and booked rate.
        if (fxSource.currencyId && normalizeCurrency(fxSource.currencyId) !== normalizeCurrency(orig.currencyId)) {
          return NextResponse.json({ success: false, message: `The credit note must be in ${normalizeCurrency(orig.currencyId)}, like its invoice.` }, { status: 400 });
        }
        fxSource = { currencyId: orig.currencyId, exchangeRate: orig.exchangeRate };
      }
    } else {
      delete body.originalInvoiceId;
      delete body.creditNoteReason;
    }
    const isDraft = body.status === SALES_INVOICE_STATUS.DRAFT;
    const requestedStatus = body.status || SALES_INVOICE_STATUS.SAVED;
    if (newPayments.length) {
      if (requestedStatus === SALES_INVOICE_STATUS.DRAFT || requestedStatus === SALES_INVOICE_STATUS.CANCELLED) {
        return NextResponse.json({ success: false, message: "Payments can't be recorded on a draft or cancelled invoice. Save the invoice first." }, { status: 400 });
      }
      const depositError = await depositAccountError(tenantId, newPayments);
      if (depositError) return NextResponse.json({ success: false, message: depositError }, { status: 400 });
    }

    if (!isDraft) {
      if (!body.customerId) {
        return NextResponse.json({ success: false, message: "Customer is required" }, { status: 400 });
      }
      if (!Array.isArray(body.lineItems) || body.lineItems.length === 0) {
        return NextResponse.json({ success: false, message: "At least one line item is required" }, { status: 400 });
      }
      const taxRequirementError = await validateInvoiceTaxRequirements(tenantId, body.lineItems);
      if (taxRequirementError) {
        return NextResponse.json({ success: false, message: taxRequirementError }, { status: 400 });
      }
    }

    const org = await Organization.findOne({ subdomain: tenantId }).lean();
    const sellerState = (org as any)?.settings?.state;

    // COR-18: resolve currency and validate positive FX rate for non-INR sales invoices.
    let fx: { currencyId: string; exchangeRate: number };
    try {
      fx = await resolveFxRate(tenantId, fxSource.currencyId, fxSource.exchangeRate);
    } catch (err) {
      if (err instanceof PaymentValidationError) return NextResponse.json({ success: false, message: err.message }, { status: err.status });
      throw err;
    }
    body.currencyId = fx.currencyId;
    body.exchangeRate = fx.exchangeRate;

    const financialIssues = body.lineItems?.length ? validateQuoteInput({ ...body, lineItems: body.lineItems }) : [];
    if (financialIssues.length) return NextResponse.json({ success: false, message: financialIssues.join(" "), code: "BUSINESS_RULE" }, { status: 400 });
    const totals = computeInvoiceTotals({
      lineItems: body.lineItems || [],
      itemLevelDiscountPercent: body.itemLevelDiscountPercent || 0,
      additionalCharges: body.additionalCharges || [],
      extraDiscount: body.extraDiscount || 0,
      extraDiscountMode: body.extraDiscountMode || "amount",
      roundOff: !!body.roundOff,
      sellerState,
      placeOfSupply: body.placeOfSupply,
      tdsRate: body.taxes?.tds || 0,
      tcsRate: body.taxes?.tcs || 0,
    });

    let number = body.number;
    if (!number) {
      const generated = await generateInvoiceNumber(tenantId, body.prefix);
      number = generated.number;
    }

    const status = resolveInvoiceStatus({
      requestedStatus,
      totalAmount: totals.totalAmount,
      payments: [],
      markedFullyPaid: body.markedFullyPaid,
      dueDate: body.dueDate,
    });

    // lineItems[].lineTotal is required by the schema but the InvoiceForm UI
    // only ever computes it client-side for display (never includes it in
    // the saved payload) — every real invoice created through the actual
    // form was failing this validation. computeInvoiceTotals already
    // computes the correct lineTotal per line as part of totals.computedLines,
    // so merge it back in here as the single, robust point of truth (not
    // relying on any caller to supply it).
    const lineItemsWithTotals = (body.lineItems || []).map((li: any, i: number) => {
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

    const invoiceFields = {
      ...body,
      tenantId,
      number,
      lineItems: lineItemsWithTotals,
      taxableAmount: totals.taxableAmount,
      totalDiscount: totals.totalDiscount,
      totalAmount: totals.totalAmount,
      taxes: {
        tds: body.taxes?.tds || 0,
        tcs: body.taxes?.tcs || 0,
        gstBreakup: totals.gstBreakup,
      },
      status,
      createdBy: session.user.id,
    };

    if (!REVENUE_RECOGNIZED_STATUSES.has(status as any)) {
      // Draft or cancelled: no ledger impact and no payments (refused above).
      const newInvoice = new SalesInvoice(invoiceFields);
      await newInvoice.save();
      return NextResponse.json({ success: true, data: newInvoice }, { status: 201 });
    }

    // An issued invoice posts revenue/receivable/tax to the General Ledger. MA-1: the invoice, its journal, the
    // payments entered on the form (each a real Payment + receipt journal) and the "Mark as fully paid" shortfall
    // payment are written in one transaction, so a failure anywhere leaves nothing behind.
    let newInvoice: any;
    try {
      newInvoice = await retryOnDuplicateJournalName(() =>
        runFinancialTransaction(async (tx) => {
          const doc = new SalesInvoice(invoiceFields);
          await postSalesInvoiceJournal({
            invoice: doc,
            tenantId,
            createdBy: session.user.id,
            current: { taxableAmount: totals.taxableAmount, totalTax: totals.totalTax, tcsAmount: totals.tcsAmount, tdsAmount: totals.tdsAmount, cgst: totals.cgst, sgst: totals.sgst, igst: totals.igst, roundOffAmount: totals.roundOffAmount },
            tx,
          });
          await applyNewSplitPayments({ tenantId, invoice: doc, rows: newPayments, createdBy: session.user.id, tx });

          // "Mark as fully paid" without enough real payments: a real payment for the remainder relieves Accounts
          // Receivable (it used to only flip the status, overstating AR).
          const shortfall = Math.round((totals.totalAmount - paidTotal(doc.payments)) * 100) / 100;
          if (doc.markedFullyPaid && shortfall > 0.005) {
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

          doc.status = resolveInvoiceStatus({ requestedStatus, totalAmount: totals.totalAmount, payments: doc.payments, markedFullyPaid: doc.markedFullyPaid, dueDate: doc.dueDate }) as typeof doc.status;
          await doc.save(tx ? { session: tx.session } : {});
          return doc;
        }),
      );
    } catch (postingError: any) {
      if (postingError?.code === 11000) throw postingError; // invoice number taken: handled below (409)
      const closed = closedYearResponse(postingError);
      if (closed) return closed;
      const status = postingError instanceof FinancialTransactionError ? postingError.status : 400;
      return NextResponse.json({ success: false, message: postingError.message }, { status });
    }
    newInvoice.$session(null); // that session has ended
    if (newInvoice.status === SALES_INVOICE_STATUS.PAID) {
      await advanceSaleOrderOnInvoicePaid(tenantId, newInvoice._id);
    }

    return NextResponse.json({ success: true, data: newInvoice }, { status: 201 });
  } catch (error: any) {
    if (error?.code === 11000) {
      return NextResponse.json(
        { success: false, message: "That invoice number is already in use. Please choose another." },
        { status: 409 },
      );
    }
    console.error("Sales Invoices POST error:", error);
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}
