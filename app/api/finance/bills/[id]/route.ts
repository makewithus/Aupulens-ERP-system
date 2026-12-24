import { rejectForeignRecords } from "@/lib/tenant/foreignCustomer";
import { rejectForeignCustomer } from "@/lib/tenant/foreignCustomer";
import { computeBillTotals } from "@/lib/accounting/billMath";
import { NextRequest, NextResponse } from "next/server";
import { requireTenantId } from "@/lib/auth/requireTenantId";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import Invoice from "@/models/finance/Invoice";
import Product from "@/models/inventory/Product";
import JournalEntry from "@/models/finance/JournalEntry";
import Account from "@/models/finance/Account";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import {
  DOCUMENT_STATUS,
  PAYMENT_STATE,
  VOUCHER_STATUS,
  VOUCHER_TYPE,
  isValidTransition,
  type DocumentStatus,
} from "@/lib/constants/statuses";
import { validateJournalLinesForPosting } from "@/lib/accounting/journal-validation";
import { PaymentValidationError, postInvoicePayment } from "@/lib/accounting/payments";
import { documentFxRate, inrMinor, normalizeCurrency, resolveFxRate } from "@/lib/accounting/fxRate";
import { createPostedJournalEntry, PostingRuleError, reverseJournal, updateJournalEntry, type PostingTx } from "@/lib/accounting/posting";
import { FiscalYearClosedError } from "@/lib/accounting/fiscalYearLock";
import { FinancialTransactionError, reloadUnchanged, runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { assertTransactionNotLocked, TransactionLockError } from "@/lib/accounting/transactionLock";
import { allocateGrniToBill } from "@/lib/accounting/grniClearing";
import { businessDate } from "@/lib/accounting/reportDate";
import { recomputePOBilledQty } from "@/lib/accounting/matching";
import { comparePurchaseLineTax } from "@/lib/tax/purchaseTaxCompare";
import { enqueueModuleEvent } from "@/lib/events/outbox";
import { appendAudit } from "@/lib/audit/chain";
import { billApprovalRule, SOLE_USER_NOTICE } from "@/lib/accounting/billApproval";

import { splitGst, GST_INPUT_ROLES, GstValidationError } from "@/lib/accounting/gst";
import { AccountRoleError, getRoleAccount } from "@/lib/accounting/accountRoles";

const roundCurrency = (value: number) => Number(value.toFixed(2));

/** What an approver signs off, in one comparable form: the screen sends every field back, so only a changed value is an edit. */
function approvedContent(bill: any, body: any = {}) {
  const id = (v: any) => String(v?._id ?? v ?? "");
  const num = (v: any) => Number(v) || 0;
  const text = (v: any) => String(v ?? "").trim();
  const currency = normalizeCurrency(bill.currencyId);
  return JSON.stringify([
    id(bill.partnerId), currency, currency === "INR" ? 1 : num(bill.exchangeRate),
    num(bill.amountUntaxed), num(bill.amountTax), num(bill.amountTotal),
    Boolean(bill.gstInputEligible), text(bill.supplierState), text(bill.placeOfSupply),
    text(body.poReference ?? bill.poReference), businessDate(body.invoiceDate ?? bill.invoiceDate),
    (bill.invoiceLines ?? []).map((l: any) => [id(l.productId), text(l.name), num(l.quantity), num(l.priceUnit), num(l.priceSubtotal), num(l.discount), num(l.taxRate), id(l.accountId), text(l.hsnSacCode)]),
  ]);
}

async function ensureBillPostingJournal(
  currentBill: any,
  tenantId: string,
  createdByUserId: string,
  tx: PostingTx | null = null,
) {
  if (!currentBill.invoiceLines?.length) {
    throw new FinancialTransactionError("At least one bill line is required before posting.", 422);
  }

  let payableAccountId = currentBill.payableAccountId;
  if (!payableAccountId) {
    const defaultPayable = await getRoleAccount(tenantId, "ap_control", { session: tx?.session });
    payableAccountId = defaultPayable._id;
    currentBill.payableAccountId = defaultPayable._id;
  }

  // §66.4 default_expense: the fallback when a bill line has no account (F4: the tech guide's B3 would block instead).
  for (const line of currentBill.invoiceLines || []) {
    if (line.accountId) continue;
    line.accountId = (await getRoleAccount(tenantId, "default_expense", { session: tx?.session }))._id as any;
  }

  const fxRate = documentFxRate(currentBill);

  const subtotal = currentBill.invoiceLines.reduce(
    (sum: number, line: any) => sum + (Number(line.priceSubtotal) || 0),
    0,
  );
  const rawTotal = roundCurrency(Number(currentBill.amountTotal) || 0);
  const rawInputTax = currentBill.gstInputEligible ? roundCurrency(Number(currentBill.amountTax) || 0) : 0;
  if (rawInputTax < 0 || rawInputTax > rawTotal) throw new FinancialTransactionError("Input GST must be between zero and the bill total.", 422);
  const total = roundCurrency(rawTotal * fxRate);
  const inputTax = roundCurrency(rawInputTax * fxRate);
  const expenseTotal = roundCurrency(total - inputTax);
  const baseUntaxed = roundCurrency((Number(currentBill.amountUntaxed) || 0) * fxRate);
  const baseTax = roundCurrency((Number(currentBill.amountTax) || 0) * fxRate);
  const inputLines: any[] = [];
  if (inputTax > 0) {
    const parts = splitGst(inputTax, currentBill.supplierState, currentBill.placeOfSupply);
    for (const head of ["cgst", "sgst", "igst"] as const) {
      if (!parts[head]) continue;
      const account = await getRoleAccount(tenantId, GST_INPUT_ROLES[head], { session: tx?.session });
      inputLines.push({ accountId: account._id, debit: parts[head], credit: 0, label: `${head.toUpperCase()} input credit — ${currentBill.name}`, sourceDocument: currentBill.name, sourceId: currentBill._id });
    }
  }
  const grni = await allocateGrniToBill(currentBill, tenantId, tx?.session ?? null);
  let allocated = 0;
  const expenseLines = currentBill.invoiceLines.flatMap((line: any, index: number) => {
    const amount =
      index === currentBill.invoiceLines.length - 1
        ? roundCurrency(expenseTotal - allocated)
        : roundCurrency(
            subtotal > 0
              ? ((Number(line.priceSubtotal) || 0) / subtotal) * expenseTotal
              : expenseTotal / currentBill.invoiceLines.length,
          );
    allocated = roundCurrency(allocated + amount);

    // Received goods clear GRNI at the receipt's value; a price difference or tax without credit stays on the line's account.
    const clears = grni ? (line.grniClearedMinor ?? 0) / 100 : 0;
    const rest = roundCurrency(amount - clears);
    const source = { sourceDocument: currentBill.name, sourceId: currentBill._id };
    return [
      ...(clears ? [{ accountId: grni!._id, label: `Goods received: ${line.name || currentBill.name}`, debit: clears, credit: 0, ...source }] : []),
      ...(rest || !clears ? [{ accountId: line.accountId, label: line.name || currentBill.name, debit: Math.max(rest, 0), credit: Math.max(-rest, 0), ...source }] : []),
    ];
  });

  const lineIds = [
    ...expenseLines,
    ...inputLines,
    {
      accountId: payableAccountId,
      partnerId: currentBill.partnerId,
      label: `Payable for ${currentBill.name}`,
      debit: 0,
      credit: total,
      maturityDate: currentBill.dueDate,
      sourceDocument: currentBill.name,
      sourceId: currentBill._id,
    },
  ];

  const validationError = validateJournalLinesForPosting(lineIds);
  if (validationError) {
    throw new FinancialTransactionError(validationError, 422);
  }

  const entryName = `JE/${currentBill.name}`;
  const existingEntry = await JournalEntry.findOne({
    "header.ref": currentBill.name,
    tenantId,
  }).session(tx?.session ?? null);

  if (existingEntry) {
    if (existingEntry.status === DOCUMENT_STATUS.POSTED) {
      // Reused as posted, so nothing new was cleared from GRNI.
      for (const line of currentBill.invoiceLines) Object.assign(line, { grniClearedMinor: undefined, grniClearedQty: undefined });
      currentBill.journalId = existingEntry._id;
      return existingEntry;
    }

    const updated = await updateJournalEntry(
      tenantId,
      existingEntry._id,
      {
        lineIds,
        totals: {
          amountUntaxed: baseUntaxed,
          amountTax: baseTax,
          amountTotal: total,
        },
        voucherType: VOUCHER_TYPE.PURCHASE,
        voucherStatus: VOUCHER_STATUS.POSTED,
        status: DOCUMENT_STATUS.POSTED,
        ledgerUpdatedAt: new Date(),
      },
      { tx },
    );
    currentBill.journalId = updated?._id ?? existingEntry._id;
    return updated ?? existingEntry;
  }

  const journalEntry = await createPostedJournalEntry({
    tenantId,
    origin: "purchase",
    header: {
      name: entryName,
      date: currentBill.invoiceDate || new Date(),
      ref: currentBill.name,
      journalType: "purchase",
    },
    voucherType: VOUCHER_TYPE.PURCHASE,
    lineIds,
    totals: {
      amountUntaxed: baseUntaxed,
      amountTax: baseTax,
      amountTotal: total,
    },
    createdBy: createdByUserId,
  }, tx);

  currentBill.journalId = journalEntry._id;
  return journalEntry;
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const tenantIdGuard = requireTenantId(session);
    if (tenantIdGuard) return tenantIdGuard;
    const tenantId = (session.user as any).tenantId;
    const { id } = await params;
    await dbConnect();

    const item = await Invoice.findOne({ _id: id, tenantId }).populate(
          "partnerId",
          "header.name contact_details.email",
        ).lean();

    if (!item) {
      return NextResponse.json({ error: "Bill not found" }, { status: 404 });
    }

    return NextResponse.json(item);
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const tenantIdCheck = requireTenantId(session);
    if (tenantIdCheck) return tenantIdCheck;
    const tenantId = (session.user as any).tenantId;
    const { id } = await params;
    const body = await req.json();

    await dbConnect();
    const foreignPartner = await rejectForeignCustomer(body.partnerId, tenantId);
    if (foreignPartner) return foreignPartner;
    const foreignRef = await rejectForeignRecords([[Account, (body.invoiceLines ?? []).map((l: any) => l.accountId)]], tenantId);
    if (foreignRef) return foreignRef;

    // Get current bill to check status change
    const currentBill = await Invoice.findOne({ _id: id, tenantId });
    if (!currentBill) {
      return NextResponse.json({ error: "Bill not found" }, { status: 404 });
    }
    if (currentBill.isHistoryOnly) {
      return NextResponse.json(
        { error: "Imported prior-period history bills are read-only.", code: "READ_ONLY_HISTORY" },
        { status: 409 },
      );
    }

    try {
      await assertTransactionNotLocked(tenantId, "purchases", currentBill.invoiceDate);
      if (body.invoiceDate) {
        await assertTransactionNotLocked(tenantId, "purchases", body.invoiceDate);
      }
      // C-20: a payment posted below is dated by its payment date. Checked here, before the bill itself may be posted,
      // so a locked payment period can't leave a posted bill journal behind. Mirrors `wantsPaymentPosting` below.
      if (body.paymentState === PAYMENT_STATE.PAID || body.status === "paid" || body.paymentAmount !== undefined) {
        await assertTransactionNotLocked(tenantId, "purchases", body.paidDate ? new Date(body.paidDate) : new Date());
      }
    } catch (lockError) {
      if (lockError instanceof TransactionLockError) {
        return NextResponse.json({ error: lockError.message }, { status: 403 });
      }
      throw lockError;
    }

    // Cancelling a posted bill reverses its journal in the same transaction. Nothing else in the request applies.
    if (currentBill.state === DOCUMENT_STATUS.POSTED && body.state === DOCUMENT_STATUS.CANCELLED) {
      const today = new Date();
      await assertTransactionNotLocked(tenantId, "purchases", today);
      const item = await runFinancialTransaction(async (tx) => {
        const bill: any = tx ? await reloadUnchanged(Invoice, { _id: id, tenantId }, currentBill, tx) : currentBill;
        const total = Number(bill.amountTotal) || 0;
        if ((bill.paymentState ?? PAYMENT_STATE.NOT_PAID) === PAYMENT_STATE.PAID || Math.abs((bill.amountResidual ?? total) - total) > 0.005) {
          throw new FinancialTransactionError("This bill has payments, so it can't be cancelled. Reverse its payments first.", 409);
        }
        const journalId = bill.journalId ?? bill.journalEntryId;
        if (!journalId) throw new FinancialTransactionError("This bill has no linked journal. Reverse its entry with an adjustment journal.", 409);
        await reverseJournal(tenantId, journalId, { date: today, ref: `Cancelled: ${bill.name}`, createdBy: session.user.id }, tx);
        Object.assign(bill, { state: DOCUMENT_STATUS.CANCELLED, amountResidual: 0, paymentState: PAYMENT_STATE.NOT_PAID });
        return bill.save();
      });
      await recomputePOBilledQty(item.poReference, tenantId).catch((e) => console.error("PO billed quantity refresh failed on bill cancel:", e));
      return NextResponse.json({ success: true, item });
    }

    // MA-2: the residual and the move type are server-owned (the form echoes them back; never trusted).
    for (const key of ["_id", "tenantId", "createdBy", "journalId", "createdAt", "amountResidual", "moveType", "approvedBy", "approvedAt"]) delete body[key];
    const financialFields = ["invoiceLines", "amountUntaxed", "amountTax", "amountTotal", "gstInputEligible", "supplierState", "placeOfSupply", "partnerId", "currencyId", "exchangeRate"];
    // Older bills store no rate and the form may echo 1; an INR rate is never an edit.
    if (currentBill.state === DOCUMENT_STATUS.POSTED && normalizeCurrency(currentBill.currencyId) === "INR") delete body.exchangeRate;
    // §61.14 #6: the stored rate belongs to the stored currency, so a new currency needs its own.
    if (currentBill.state !== DOCUMENT_STATUS.POSTED && body.state !== DOCUMENT_STATUS.CANCELLED && body.state !== DOCUMENT_STATUS.REJECTED) {
      const currency = normalizeCurrency(body.currencyId ?? currentBill.currencyId);
      const stored = currency === normalizeCurrency(currentBill.currencyId) ? currentBill.exchangeRate : undefined;
      Object.assign(body, await resolveFxRate(tenantId, currency, body.exchangeRate ?? stored));
    }
    if (currentBill.state === DOCUMENT_STATUS.POSTED && financialFields.some((key) => key in body && JSON.stringify(body[key]) !== JSON.stringify((currentBill as any)[key]))) {
      return NextResponse.json({ error: "Posted bill amounts and GST cannot be edited. Use a reversal or adjustment journal." }, { status: 400 });
    }
    const signedOff = approvedContent(currentBill);
    const storedState = currentBill.state;
    if (currentBill.state !== DOCUMENT_STATUS.POSTED) {
      for (const key of financialFields) if (key in body) (currentBill as any)[key] = body[key];
    }
    if (currentBill.state !== DOCUMENT_STATUS.POSTED && body.invoiceLines?.length) {
      const productIds = body.invoiceLines.map((line: any) => line.productId).filter(Boolean);
      const products = productIds.length ? await Product.find({ _id: { $in: productIds }, tenantId }).lean() : [];
      const productById = new Map(products.map((product: any) => [String(product._id), product]));
      body.invoiceLines = body.invoiceLines.map((line: any) => {
        const comparison = line.productId
          ? comparePurchaseLineTax(line, productById.get(String(line.productId)))
          : { status: "not_applicable", differences: [] };
        return { ...line, taxComparison: comparison };
      });
      body.taxMismatchStatus = body.invoiceLines.some((line: any) => line.taxComparison?.status === "mismatch")
        ? "mismatch"
        : body.invoiceLines.some((line: any) => line.taxComparison?.status === "matched")
          ? "matched"
          : "not_applicable";
      if (body.taxMismatchStatus === "mismatch") {
        body.manualReviewRequired = true;
        body.discrepancyNotes = body.discrepancyNotes || "Supplier bill tax details differ from product master.";
      }
    }
    if (currentBill.state !== DOCUMENT_STATUS.POSTED && body.invoiceLines?.length && body.invoiceLines.every((l: any) => l.taxRate !== undefined)) {
      const computed = computeBillTotals(body.invoiceLines);
      Object.assign(body, computed); Object.assign(currentBill, computed);
    }
    // MA-2: a bill can only be paid once posted, so before that nothing is paid and the balance is the full total.
    if (currentBill.state !== DOCUMENT_STATUS.POSTED) body.amountResidual = Number(currentBill.amountTotal) || 0;
    if (currentBill.state === DOCUMENT_STATUS.POSTED && body.state && body.state !== DOCUMENT_STATUS.POSTED) return NextResponse.json({ error: "Reverse the posted bill with an adjustment journal before changing its state." }, { status: 400 });
    // C-15: a bill that references a PO gets its match status from the server, never from the request.
    // Bills without a PO keep the user's own match/discrepancy marking (C-16), as before.
    const poReference = String(body.poReference ?? currentBill.poReference ?? "").trim();
    let poMatchStatus = body.poMatchStatus ?? currentBill.poMatchStatus;
    let poMatchNotes = "";
    if (poReference) {
      delete body.poMatchStatus;
      poMatchStatus = currentBill.poMatchStatus;
      if (currentBill.state !== DOCUMENT_STATUS.POSTED) {
        const { evaluatePOMatch } = await import("@/lib/accounting/matching");
        const match = await evaluatePOMatch(
          { _id: currentBill._id, invoiceLines: currentBill.invoiceLines, poMatchType: body.poMatchType ?? currentBill.poMatchType },
          poReference,
          tenantId,
        );
        poMatchStatus = match.isMatch ? "matched" : "mismatch";
        poMatchNotes = match.discrepancies.join(" ");
      }
    } else {
      if (body.poMatchStatus === "mismatch") {
        body.manualReviewRequired = true;
        body.state = DOCUMENT_STATUS.DRAFT;
      }

      if (body.poMatchStatus === "matched") {
        body.manualReviewRequired = false;
        if (!body.state && currentBill.state === DOCUMENT_STATUS.DRAFT) {
          body.state = DOCUMENT_STATUS.PENDING_APPROVAL;
        }
      }
    }

    if (body.status === "paid" && !body.paymentState) {
      body.paymentState = PAYMENT_STATE.PAID;
    }

    if (body.paymentState === PAYMENT_STATE.IN_PAYMENT && !body.paymentScheduledDate) {
      body.paymentScheduledDate = new Date();
    }

    if (body.paymentState === PAYMENT_STATE.PAID && !body.paidDate) {
      body.paidDate = new Date();
    }

    // MA-2: payment state is server-owned. A client may only schedule a payment (not_paid -> in_payment) or request
    // one (paid / paymentAmount: the payment branch below posts a real payment); any other value keeps the stored
    // one. paidDate is only the requested payment's date; the payment itself sets the stored paidDate.
    const storedPaymentState = currentBill.paymentState || PAYMENT_STATE.NOT_PAID;
    const schedulesPayment = body.paymentState === PAYMENT_STATE.IN_PAYMENT && storedPaymentState === PAYMENT_STATE.NOT_PAID;
    const requestsPaid = body.paymentState === PAYMENT_STATE.PAID && storedPaymentState !== PAYMENT_STATE.PAID;
    if (!schedulesPayment && !requestsPaid) delete body.paymentState;
    if (!requestsPaid && body.paymentAmount === undefined) delete body.paidDate;

    // C-38: "Save" resends the current state (and Mark Discrepancy sets draft on a draft). That is no
    // transition, so treat it like a PATCH without a state; real transitions are still validated below.
    if (body.state === currentBill.state) delete body.state;

    const targetState = (body.state ?? currentBill.state) as DocumentStatus;
    if (body.state && !isValidTransition(currentBill.state as DocumentStatus, targetState)) {
      return NextResponse.json(
        {
          error: `Invalid state transition from ${currentBill.state} to ${targetState}`,
        },
        { status: 400 },
      );
    }

    const wantsPayment = body.paymentState === PAYMENT_STATE.PAID || body.paymentAmount !== undefined;
    // §61.14 #14: maker-checker SoD — above the set limit, the user who created a bill cannot approve or post it.
    // Paying an approved bill posts it. A one-person company may, with a notice and an audit row.
    const approvesOwnBill =
      (body.state === DOCUMENT_STATUS.APPROVED || body.state === DOCUMENT_STATUS.POSTED ||
        (wantsPayment && currentBill.state === DOCUMENT_STATUS.APPROVED)) &&
      currentBill.createdBy &&
      String(currentBill.createdBy) === String(session.user.id);
    const ownBillRule = approvesOwnBill ? await billApprovalRule(tenantId, inrMinor(currentBill, currentBill.amountTotal)) : null;
    if (ownBillRule === "second_person") {
      return NextResponse.json(
        { error: "The user who created this bill cannot approve or post it.", code: "SOD_VIOLATION" },
        { status: 403 },
      );
    }
    const soleUser = ownBillRule === "sole_user";
    if (body.state === DOCUMENT_STATUS.APPROVED && currentBill.state !== DOCUMENT_STATUS.APPROVED) {
      body.approvedBy = session.user.id;
      body.approvedAt = new Date();
    }
    // An approval covers what the approver saw: changed amounts, vendor, accounts or date need a new one.
    if (currentBill.state === DOCUMENT_STATUS.APPROVED && body.state !== DOCUMENT_STATUS.CANCELLED && approvedContent(currentBill, body) !== signedOff) {
      if (body.state || wantsPayment) {
        return NextResponse.json(
          { error: "This bill was changed after it was approved. Save the change and have it approved again.", code: "REAPPROVAL_REQUIRED" },
          { status: 409 },
        );
      }
      Object.assign(body, { state: DOCUMENT_STATUS.DRAFT, approvedBy: null, approvedAt: null });
    }

    if (
      (body.state === DOCUMENT_STATUS.PENDING_APPROVAL ||
        body.state === DOCUMENT_STATUS.APPROVED ||
        body.state === DOCUMENT_STATUS.POSTED) &&
      poMatchStatus !== "matched"
    ) {
      return NextResponse.json(
        {
          error: `PO matching is required before AP invoice approval and posting.${poMatchNotes ? ` ${poMatchNotes}` : ""}`,
        },
        { status: 400 },
      );
    }

    // EVT-03 (D32): the bill's posting event, in the same transaction as its journal.
    const emitBillPosted = (bill: any, tx: PostingTx | null) =>
      enqueueModuleEvent(tenantId, "purchase.bill.posted", bill._id, {
        documentId: bill._id, documentNumber: bill.name, status: DOCUMENT_STATUS.POSTED, journalEntryId: bill.journalId, amountMinor: inrMinor(bill, bill.amountTotal),
      }, tx?.session);

    // C-21 (D-14): posting, payment and the bill update run as one transaction (see lib/accounting/financialTransaction.ts).
    const postPayAndUpdate = async (currentBill: any, body: any, tx: PostingTx | null, unchanged: object = {}): Promise<{ bill?: any; response?: NextResponse }> => {
      // Approval is the only approval: it posts the journal in the same transaction, so a refused posting leaves the bill unapproved.
      if (body.state === DOCUMENT_STATUS.APPROVED && currentBill.state !== DOCUMENT_STATUS.APPROVED) {
        for (const key of ["name", "invoiceDate", "dueDate", "poReference", "payableAccountId"]) if (key in body) currentBill[key] = body[key];
        Object.assign(currentBill, { state: DOCUMENT_STATUS.APPROVED, approvedBy: body.approvedBy, approvedAt: body.approvedAt });
        body.state = DOCUMENT_STATUS.POSTED;
      }

      if (body.state === DOCUMENT_STATUS.POSTED && currentBill.state !== DOCUMENT_STATUS.POSTED) {
        if (currentBill.state !== DOCUMENT_STATUS.APPROVED) {
          return { response: NextResponse.json(
            {
              error:
                "Bill must be approved before posting to ledger.",
            },
            { status: 400 },
          ) };
        }

        await ensureBillPostingJournal(currentBill, tenantId, session.user.id, tx);
        currentBill.state = DOCUMENT_STATUS.POSTED;
        // C-44: posting puts the full total in payables and nothing can be paid before posting, so the balance is the total.
        currentBill.amountResidual = Number(currentBill.amountTotal) || 0;
        await currentBill.save();
        body.state = DOCUMENT_STATUS.POSTED;
        await emitBillPosted(currentBill, tx);
      }

      const wantsPaymentPosting =
        body.paymentState === PAYMENT_STATE.PAID || body.paymentAmount !== undefined;

      if (wantsPaymentPosting) {
        if (currentBill.state !== DOCUMENT_STATUS.POSTED) {
          if (currentBill.state !== DOCUMENT_STATUS.APPROVED) {
            return { response: NextResponse.json(
              {
                error:
                  "Bill must be approved and posted before payment execution.",
              },
              { status: 400 },
            ) };
          }

          await ensureBillPostingJournal(currentBill, tenantId, session.user.id, tx);
          currentBill.state = DOCUMENT_STATUS.POSTED;
          currentBill.amountResidual = Number(currentBill.amountTotal) || 0; // C-44, as above
          await emitBillPosted(currentBill, tx);
        }

        const paid = await postInvoicePayment({
          invoice: currentBill,
          tenantId,
          createdBy: session.user.id,
          amount:
            body.paymentAmount !== undefined
              ? Number(body.paymentAmount)
              : undefined,
          paymentDate: body.paidDate ? new Date(body.paidDate) : new Date(),
          paymentAccountId: body.paymentAccountId,
          reference: body.reference,
          chequeNumber: body.chequeNumber,
          paymentRate: body.paymentRate,
          tx,
        });

        // EVT-03 (D32): one event per payment journal (a no-op payment posts none).
        if (paid.journalEntryId) {
          await enqueueModuleEvent(tenantId, "purchase.bill.payment_posted", paid.journalEntryId, {
            documentId: currentBill._id, documentNumber: currentBill.name, status: paid.paymentState, journalEntryId: paid.journalEntryId, amountMinor: inrMinor(currentBill, paid.amountApplied),
          }, tx?.session);
        }
        body.state = currentBill.state;
        body.amountResidual = currentBill.amountResidual;
        body.paymentState = currentBill.paymentState;
        if (currentBill.paidDate) body.paidDate = currentBill.paidDate;
        else delete body.paidDate; // MA-2: a partial payment doesn't make the bill paid
        await currentBill.save();
      }

      // Posting saved the lines with what they cleared from GRNI; the request's copy doesn't have it.
      if (currentBill.state === DOCUMENT_STATUS.POSTED) delete body.invoiceLines;
      const bill = await Invoice.findOneAndUpdate(
        { _id: id, tenantId, ...unchanged },
        { $set: body },
        { new: true, session: tx?.session ?? null },
      );
      if (!bill) throw new FinancialTransactionError("This document was changed by another request. Reload it and try again.", 409);
      return { bill };
    };

    const wantsPosting = (body.state === DOCUMENT_STATUS.APPROVED || body.state === DOCUMENT_STATUS.POSTED) && currentBill.state !== DOCUMENT_STATUS.POSTED;
    // C-39 (D-13): a PO bill entering approval is re-checked, saved and matched in one transaction that first writes
    // the PO, so concurrent approvals on one PO write-conflict and the retried one sees the other bill as matched.
    const matchOnApproval = Boolean(poReference) && currentBill.state !== DOCUMENT_STATUS.POSTED &&
      (body.state === DOCUMENT_STATUS.PENDING_APPROVAL || body.state === DOCUMENT_STATUS.APPROVED || body.state === DOCUMENT_STATUS.POSTED);
    let matchedInTransaction = false;
    const auditSoleUser = async (result: { bill?: any }, tx: PostingTx | null) => {
      if (!soleUser || !result.bill) return;
      await appendAudit({
        tenantId, objectType: "purchase.bill", objectId: id, action: "self_approval",
        actor: { kind: "user", id: String(session.user.id), name: session.user.name ?? undefined },
        fromState: storedState, toState: result.bill.state, docNumber: result.bill.name,
        reason: SOLE_USER_NOTICE, reasonCode: "SOLE_USER", session: tx?.session,
      });
    };
    const outcome = wantsPosting || wantsPayment || matchOnApproval || soleUser
      ? await runFinancialTransaction(async (tx) => {
          matchedInTransaction = false;
          if (!tx) {
            const result = await postPayAndUpdate(currentBill, body, null);
            await auditSoleUser(result, null);
            return result;
          }
          const { evaluatePOMatch, runPOMatching } = await import("@/lib/accounting/matching");
          if (matchOnApproval) await PurchaseOrder.updateOne({ name: poReference, tenantId }, { $set: { updatedAt: new Date() } }, { session: tx.session });
          // Fresh copies per attempt: a retried attempt must not see the aborted attempt's in-memory changes.
          const fresh: any = await reloadUnchanged(Invoice, { _id: id, tenantId }, currentBill, tx);
          if (fresh.state !== DOCUMENT_STATUS.POSTED) for (const key of financialFields) if (key in body) fresh[key] = body[key];
          if (matchOnApproval) {
            const match = await evaluatePOMatch(
              { _id: fresh._id, invoiceLines: fresh.invoiceLines, poMatchType: body.poMatchType ?? fresh.poMatchType },
              poReference,
              tenantId,
              tx.session,
            );
            if (!match.isMatch) {
              throw new FinancialTransactionError(`PO matching is required before AP invoice approval and posting. ${match.discrepancies.join(" ")}`.trim(), 400);
            }
          }
          const result = await postPayAndUpdate(fresh, { ...body }, tx);
          if (matchOnApproval && result.bill) {
            await runPOMatching(id, tenantId, tx.session);
            matchedInTransaction = true;
          }
          await auditSoleUser(result, tx);
          return result;
        })
      : await postPayAndUpdate(currentBill, body, null, { updatedAt: currentBill.updatedAt }); // an edit and an approval can't cross
    if (outcome.response) return outcome.response;
    const bill = outcome.bill;

    if (bill && !matchedInTransaction) {
      try {
        const { runPOMatching } = await import("@/lib/accounting/matching");
        await runPOMatching(String(bill._id), tenantId);
      } catch (matchError) {
        console.error("Auto-matching failed on bill update:", matchError);
      }
    }

    const finalBill = await Invoice.findOne({ _id: id, tenantId }).populate(
      "partnerId",
      "header.name contact_details.email",
    );

    return NextResponse.json({ success: true, item: finalBill || bill, ...(soleUser ? { notice: SOLE_USER_NOTICE } : {}) });
  } catch (error: any) {
    if (error instanceof AccountRoleError) {
      return NextResponse.json({ error: error.message, code: error.code, role: error.role }, { status: error.status });
    }
    if (error instanceof GstValidationError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    if (error instanceof PaymentValidationError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof FiscalYearClosedError) return NextResponse.json(error.body, { status: error.status });
    if (error instanceof PostingRuleError) return NextResponse.json(error.body, { status: error.status });
    if (error instanceof TransactionLockError) return NextResponse.json({ error: error.message }, { status: 403 });
    if (error instanceof FinancialTransactionError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await auth();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const tenantIdCheck = requireTenantId(session);
    if (tenantIdCheck) return tenantIdCheck;
    const tenantId = (session.user as any).tenantId;
    const { id } = await params;
    await dbConnect();

    const existingBill = await Invoice.findOne({ _id: id, tenantId });
    if (existingBill?.isHistoryOnly) {
      return NextResponse.json(
        { error: "Imported prior-period history bills are read-only.", code: "READ_ONLY_HISTORY" },
        { status: 409 },
      );
    }
    if (existingBill?.state === DOCUMENT_STATUS.POSTED) return NextResponse.json({ error: "Posted bills cannot be deleted. Reverse their accounting entries first." }, { status: 400 });
    if (existingBill) {
      try {
        await assertTransactionNotLocked(tenantId, "purchases", existingBill.invoiceDate);
      } catch (lockError) {
        if (lockError instanceof TransactionLockError) {
          return NextResponse.json({ error: lockError.message }, { status: 403 });
        }
        throw lockError;
      }
    }

    const bill = await Invoice.findOneAndDelete({ _id: id, tenantId });

    if (!bill) {
      return NextResponse.json({ error: "Bill not found" }, { status: 404 });
    }

    if (bill.poReference) {
      try {
        const { recomputePOBilledQty } = await import("@/lib/accounting/matching");
        await recomputePOBilledQty(bill.poReference, tenantId);
      } catch (matchError) {
        console.error("PO billed quantity refresh failed on bill delete:", matchError);
      }
    }

    return NextResponse.json({ success: true });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
