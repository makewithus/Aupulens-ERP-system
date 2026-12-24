import Account from "@/models/finance/Account";
import { rejectForeignRecords } from "@/lib/tenant/foreignCustomer";
import { rejectForeignCustomer } from "@/lib/tenant/foreignCustomer";
import { computeBillTotals } from "@/lib/accounting/billMath";
import { NextRequest, NextResponse } from "next/server";
import { inrMinorExpr, PaymentValidationError, resolveFxRate } from "@/lib/accounting/fxRate";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import Invoice from "@/models/finance/Invoice";
import ExtractedDocument from "@/models/ai/ExtractedDocument";
import { DOC_INTEL_STATUS, DOC_INTEL_TYPE } from "@/lib/docIntel/extractionSchemas";
import { findPartnerByName } from "@/lib/finance/billIntake";
import mongoose from "mongoose";
import { ageingDueFilter } from "@/lib/analytics/metrics/ageing";
import { getNextSequenceAtLeast } from "@/lib/sales/invoiceNumbering";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import Party from "@/models/shared/Party";
import { loadDocParties } from "@/lib/accounting/journalParties";
import Product from "@/models/inventory/Product";
import {
  DOCUMENT_STATUS,
  DOCUMENT_STATUS_VALUES,
  PAYMENT_STATE,
  PAYMENT_STATE_VALUES,
} from "@/lib/constants/statuses";
import { assertTransactionNotLocked, TransactionLockError } from "@/lib/accounting/transactionLock";
import { comparePurchaseLineTax } from "@/lib/tax/purchaseTaxCompare";

function serializeBill(bill: any) {
  const partner = bill.partnerId;
  const vendor = bill.vendorId;
  const isOverdue =
    bill.paymentState !== PAYMENT_STATE.PAID &&
    bill.state === DOCUMENT_STATUS.POSTED &&
    bill.dueDate &&
    new Date(bill.dueDate).getTime() < Date.now();
  const paymentStatus =
    bill.paymentState === PAYMENT_STATE.PAID
      ? "paid"
      : bill.paymentState === PAYMENT_STATE.OVERDUE || isOverdue
        ? "overdue"
        : bill.state === DOCUMENT_STATUS.POSTED
          ? "posted"
          : bill.state;

  return {
    ...bill,
    name: bill.migrationOriginalBillNumber || bill.name,
    billNumber: bill.migrationOriginalBillNumber || bill.name,
    vendorName: vendor?.name || partner?.header?.name || "Unknown Vendor",
    vendorEmail: vendor?.contactEmail || partner?.contact_details?.email || "",
    total: Number(bill.amountTotal) || 0,
    currency: bill.currencyId || "INR",
    status: paymentStatus,
    issueDate: bill.invoiceDate,
  };
}

export async function GET(req: NextRequest) {
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
    await dbConnect();

    const { searchParams } = new URL(req.url);
    const partnerId = searchParams.get("partnerId");
    const state = searchParams.get("state") || searchParams.get("status");
    const search = (searchParams.get("search") || "").trim();

    const query: any = {
      tenantId,
      moveType: "in_invoice",
    };

    if (partnerId) query.partnerId = partnerId;
    if (search) {
      const words = search.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      query.$or = [
        { name: { $regex: words.join(".*"), $options: "i" } },
        { migrationOriginalBillNumber: { $regex: words.join(".*"), $options: "i" } },
      ];
    }
    if (state === "pending") {
      query.state = { $nin: [DOCUMENT_STATUS.CANCELLED, DOCUMENT_STATUS.REJECTED] };
      query.paymentState = { $ne: PAYMENT_STATE.PAID };
    } else if (state === "draft") {
      query.state = DOCUMENT_STATUS.DRAFT;
    } else if (state === "approved") {
      query.state = DOCUMENT_STATUS.APPROVED;
    } else if (state === "posted") {
      query.state = DOCUMENT_STATUS.POSTED;
      query.paymentState = { $ne: PAYMENT_STATE.PAID };
    } else if (state === "paid" || state === "overdue") {
      if (state === "paid") {
        query.paymentState = PAYMENT_STATE.PAID;
      } else {
        query.state = { $nin: [DOCUMENT_STATUS.CANCELLED, DOCUMENT_STATUS.REJECTED] };
        query.paymentState = { $ne: PAYMENT_STATE.PAID };
        query.$or = [
          { paymentState: PAYMENT_STATE.OVERDUE },
          { state: DOCUMENT_STATUS.POSTED, dueDate: { $lt: new Date() } },
        ];
      }
    } else if (state && PAYMENT_STATE_VALUES.includes(state as any)) {
      query.paymentState = state;
    } else if (state && DOCUMENT_STATUS_VALUES.includes(state as any)) {
      query.state = state;
    }

    // CH-07: a click on an ageing bucket lists that bucket's open posted bills (due date in IST days).
    const ageing = searchParams.get("ageing");
    if (ageing) {
      const due = ageingDueFilter(ageing);
      if (!due) return NextResponse.json({ error: "Unknown ageing bucket" }, { status: 400 });
      Object.assign(query, { state: DOCUMENT_STATUS.POSTED, amountResidual: { $gt: 0 } }, due);
    }

    const dateFrom = searchParams.get("dateFrom");
    const dateTo = searchParams.get("dateTo");
    if (dateFrom || dateTo) {
      const range: any = {};
      if (dateFrom && !isNaN(Date.parse(dateFrom))) range.$gte = new Date(dateFrom);
      if (dateTo && !isNaN(Date.parse(dateTo))) {
        const end = new Date(dateTo);
        end.setHours(23, 59, 59, 999);
        range.$lte = end;
      }
      if (Object.keys(range).length > 0) query.invoiceDate = range;
    }

    const page = Math.max(1, parseInt(searchParams.get("page") || "1"));
    const limit = Math.min(1000, Math.max(1, parseInt(searchParams.get("limit") || "25")));
    const skip = (page - 1) * limit;

    const statsMatch: any = { tenantId, moveType: "in_invoice" };
    if (query.invoiceDate) statsMatch.invoiceDate = query.invoiceDate;
    const now = new Date();

    const [total, items, statsAgg] = await Promise.all([
      Invoice.countDocuments(query),
      Invoice.find(query)
        .populate({ path: "vendorId", match: { tenantId }, select: "name contactEmail phone" })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Invoice.aggregate([
        { $match: statsMatch },
        {
          $group: {
            _id: null,
            totalPayable: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $ne: ["$paymentState", PAYMENT_STATE.PAID] },
                      { $ne: ["$state", DOCUMENT_STATUS.CANCELLED] },
                      { $ne: ["$state", DOCUMENT_STATUS.REJECTED] },
                    ],
                  },
                  // What is still owed, in rupees: a posted bill's balance after part payments, else the bill's total.
                  { $divide: [inrMinorExpr({ $cond: [{ $eq: ["$state", DOCUMENT_STATUS.POSTED] }, { $ifNull: ["$amountResidual", "$amountTotal"] }, "$amountTotal"] }), 100] },
                  0,
                ],
              },
            },
            paidCount: {
              $sum: {
                $cond: [{ $eq: ["$paymentState", PAYMENT_STATE.PAID] }, 1, 0],
              },
            },
            pendingCount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $ne: ["$paymentState", PAYMENT_STATE.PAID] },
                      { $ne: ["$state", DOCUMENT_STATUS.CANCELLED] },
                      { $ne: ["$state", DOCUMENT_STATUS.REJECTED] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            overdueCount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $ne: ["$paymentState", PAYMENT_STATE.PAID] },
                      { $ne: ["$state", DOCUMENT_STATUS.CANCELLED] },
                      { $ne: ["$state", DOCUMENT_STATUS.REJECTED] },
                      {
                        $or: [
                          { $eq: ["$paymentState", PAYMENT_STATE.OVERDUE] },
                          {
                            $and: [
                              { $eq: ["$state", DOCUMENT_STATUS.POSTED] },
                              { $lt: ["$dueDate", now] },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
          },
        },
      ]),
    ]);

    await loadDocParties(items, tenantId);
    const stats = statsAgg[0] || { totalPayable: 0, pendingCount: 0, paidCount: 0, overdueCount: 0 };

    return NextResponse.json({
      items: items.map(serializeBill),
      bills: items.map(serializeBill),
      total,
      page,
      totalPages: Math.ceil(total / limit),
      stats: {
        totalPayable: Number(stats.totalPayable) || 0,
        pendingCount: Number(stats.pendingCount) || 0,
        paidCount: Number(stats.paidCount) || 0,
        overdueCount: Number(stats.overdueCount) || 0,
      },
    });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  // An uploaded bill claimed below; given back when no bill was created from it.
  let releaseDocument: (() => Promise<unknown>) | null = null;
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const tenantIdCheck = requireTenantId(session);
    if (tenantIdCheck) return tenantIdCheck;
    const tenantId = (session.user as any).tenantId;
    const body = await req.json();

    await dbConnect();

    const documentId = body.extractedDocumentId;
    if (documentId && !mongoose.isValidObjectId(documentId)) return NextResponse.json({ error: "Unknown uploaded document." }, { status: 400 });
    let partnerId = body.partnerId;
    const foreignPartner = await rejectForeignCustomer(partnerId, tenantId);
    if (foreignPartner) return foreignPartner;
    const foreignRef = await rejectForeignRecords([[Account, (body.invoiceLines ?? []).map((l: any) => l.accountId)], [Vendor, [partnerId]], [Party, [partnerId]]], tenantId);
    if (foreignRef) return foreignRef;
    if (!partnerId && (body.vendorName || body.vendorEmail)) {
      const vendorName = body.vendorName || body.vendorEmail;
      const vendorEmail = body.vendorEmail || undefined;
      let vendor = vendorEmail
        ? await Customer.findOne({
            tenantId,
            "contact_details.email": vendorEmail.toLowerCase(),
          })
        : await findPartnerByName(tenantId, vendorName, body.vendorGstin);

      if (!vendor) {
        vendor = await Customer.create({
          tenantId,
          header: {
            name: vendorName,
            is_company: true,
          },
          contact_details: {
            email: vendorEmail,
          },
          gstin: body.vendorGstin || undefined,
          createdBy: session.user.id,
        });
      }

      partnerId = vendor._id;
    }

    if (!partnerId) {
      return NextResponse.json(
        { error: "Vendor (partnerId) is required" },
        { status: 400 },
      );
    }

    // Auto-generate name logic (e.g. BILL/25-26/01/0001)
    const date = new Date();
    const year = date.getFullYear().toString().slice(-2);
    const month = (date.getMonth() + 1).toString().padStart(2, "0");
    const count = await Invoice.countDocuments({
      tenantId,
      moveType: "in_invoice",
      createdAt: {
        $gte: new Date(date.getFullYear(), date.getMonth(), 1),
      },
    });
    // NUM-10 (Phase 2, C-12 pattern): `count + 1` collided with an existing bill after any draft bill was deleted
    // (unique {tenantId, name}), blocking every new bill that month, and under concurrency. Atomic counter seeded
    // from the count keeps today's numbering; the loop skips names already taken.
    const nameFor = (seq: number) => `BILL/${year}-${parseInt(year) + 1}/${month}/${seq.toString().padStart(4, "0")}`;
    let name: string;
    do {
      name = nameFor(await getNextSequenceAtLeast(tenantId, `bill:${year}-${month}`, count));
    } while (await Invoice.exists({ tenantId, name }));

    const invoiceLines = body.invoiceLines?.length
      ? body.invoiceLines
      : (body.items || []).map((item: any) => ({
          name: item.description || "Bill line",
          quantity: Number(item.quantity) || 1,
          priceUnit: Number(item.rate) || 0,
          priceSubtotal: Number(item.amount) || 0,
          taxIds: [],
        }));
    const productIds = invoiceLines.map((line: any) => line.productId).filter(Boolean);
    const products = productIds.length ? await Product.find({ _id: { $in: productIds }, tenantId }).lean() : [];
    const productById = new Map(products.map((product: any) => [String(product._id), product]));
    const comparedLines = invoiceLines.map((line: any) => {
      const comparison = line.productId
        ? comparePurchaseLineTax(line, productById.get(String(line.productId)))
        : { status: "not_applicable", differences: [] };
      return { ...line, taxComparison: comparison };
    });
    const taxMismatchStatus = comparedLines.some((line: any) => line.taxComparison?.status === "mismatch")
      ? "mismatch"
      : comparedLines.some((line: any) => line.taxComparison?.status === "matched")
        ? "matched"
        : "not_applicable";
    const computed = comparedLines.length && comparedLines.every((l: any) => l.taxRate !== undefined) ? computeBillTotals(comparedLines) : null;
    const amountUntaxed = Number(computed?.amountUntaxed ?? body.amountUntaxed ?? body.subtotal) || 0;
    const amountTax = Number(computed?.amountTax ?? body.amountTax ?? body.taxAmount) || 0;
    const amountTotal =
      Number(computed?.amountTotal ?? body.amountTotal ?? body.total) || amountUntaxed + amountTax;

    try {
      await assertTransactionNotLocked(tenantId, "purchases", body.invoiceDate);
    } catch (lockError) {
      if (lockError instanceof TransactionLockError) {
        return NextResponse.json({ error: lockError.message }, { status: 403 });
      }
      throw lockError;
    }

    // C-37 (D-12): bills start as drafts; approval and posting go through PATCH, where the PO gate and transitions run.
    if (body.state && body.state !== DOCUMENT_STATUS.DRAFT) {
      return NextResponse.json({ error: "New bills are created as drafts. Send the draft for approval, then approve and post it." }, { status: 400 });
    }
    const { currencyId, exchangeRate } = await resolveFxRate(tenantId, body.currencyId || body.currency, body.exchangeRate);
    const billId = new mongoose.Types.ObjectId();
    // One uploaded document makes one bill, however often Save is pressed or wherever it is confirmed. The claim already
    // names the bill, so no later write can leave the document confirmed without a link.
    if (documentId) {
      const claim = { _id: documentId, tenantId, docType: DOC_INTEL_TYPE.VENDOR_BILL };
      const claimed = await ExtractedDocument.updateOne({ ...claim, status: DOC_INTEL_STATUS.EXTRACTED }, { $set: { status: DOC_INTEL_STATUS.CONFIRMED, createdRecordModel: "Invoice", createdRecordId: billId } });
      if (claimed.modifiedCount !== 1) return NextResponse.json({ error: "A bill was already made from this document. Open it in the list below.", code: "ALREADY_CONFIRMED" }, { status: 409 });
      releaseDocument = async () => {
        // The bill can exist although saving it reported an error; then the document stays linked to it.
        if (await Invoice.exists({ _id: billId, tenantId })) return;
        await ExtractedDocument.updateOne({ ...claim, createdRecordId: billId }, { $set: { status: DOC_INTEL_STATUS.EXTRACTED }, $unset: { createdRecordModel: 1, createdRecordId: 1 } });
      };
    }
    const bill = await Invoice.create({
      ...body,
      _id: billId,
      name,
      partnerId,
      moveType: "in_invoice",
      invoiceDate: body.invoiceDate ? new Date(body.invoiceDate) : new Date(),
      dueDate: body.dueDate ? new Date(body.dueDate) : new Date(),
      invoiceLines: computed?.invoiceLines || comparedLines,
      currencyId,
      exchangeRate,
      amountUntaxed,
      amountTax,
      amountTotal,
      amountResidual: amountTotal, // MA-3: a new bill is unpaid; residual and payment state are never taken from the client
      state: body.state || DOCUMENT_STATUS.DRAFT,
      paymentState: PAYMENT_STATE.NOT_PAID,
      paidDate: undefined,
      poMatchType: body.poMatchType || "2_way",
      // C-15: PO bills are matched by the server below; only bills without a PO keep the user's marking.
      poMatchStatus: (!String(body.poReference ?? "").trim() && body.poMatchStatus) || "pending",
      taxMismatchStatus,
      manualReviewRequired: body.manualReviewRequired || taxMismatchStatus === "mismatch",
      discrepancyNotes: body.discrepancyNotes || (taxMismatchStatus === "mismatch" ? "Supplier bill tax details differ from product master." : undefined),
      tenantId,
      createdBy: session.user.id,
    });

    if (bill.poReference) {
      try {
        const { runPOMatching } = await import("@/lib/accounting/matching");
        await runPOMatching(String(bill._id), tenantId);
      } catch (matchError) {
        console.error("Auto-matching failed on bill creation:", matchError);
      }
    }

    // Refetch the updated bill with matching results
    const finalBill = await Invoice.findOne({ _id: bill._id, tenantId }).lean();
    if (finalBill) await loadDocParties([finalBill], tenantId);

    return NextResponse.json({ success: true, item: finalBill || bill });
  } catch (error: any) {
    if (releaseDocument) await releaseDocument().catch((e) => console.error("Could not release the uploaded bill:", e));
    if (error instanceof PaymentValidationError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: error.message }, { status: error.name === "ValidationError" ? 422 : 500 });
  }
}
