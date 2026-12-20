import mongoose from "mongoose";
import Organization from "@/models/admin/Organization";
import Customer from "@/models/sales/Customer";
import SalesQuotation from "@/models/sales/SalesQuotation";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { generateInvoiceNumber } from "@/lib/sales/invoiceNumbering";
import { QUOTE_STATUS, SALES_INVOICE_STATUS } from "@/lib/constants/statuses";
import { computeInvoiceTotals } from "@/lib/sales/invoiceMath";
import { postSalesInvoiceJournal } from "@/lib/accounting/salesInvoicePosting";
import { ensureLedgerStoreReady } from "@/lib/accounting/ledgerStore";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";

const isTransientTxError = (err: any) =>
  Boolean(err?.hasErrorLabel?.("TransientTransactionError") || err?.errorLabels?.includes?.("TransientTransactionError"));

export class QuoteInvoiceError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

/**
 * Turns a quote into a posted sales invoice. Shared by the Quotes page
 * ("Convert to Invoice") and the Q2C pipeline ("Invoice Posted" stage) so both
 * paths produce the exact same invoice, GL entry and totals.
 *
 * Caller must have already called connectDB(). Does NOT touch the pipeline
 * board — callers run their own sync afterwards.
 *
 * Uses `runFinancialTransaction` so transient write conflicts or catalog
 * changes retry cleanly without returning a false 400.
 */
export async function convertQuoteToInvoice(params: {
  tenantId: string;
  userId: string;
  quote: any;
}) {
  const { tenantId, userId, quote } = params;
  if (quote.convertedInvoiceId) {
    const existing = await SalesInvoice.findOne({ _id: quote.convertedInvoiceId, tenantId });
    if (existing) return existing;
    throw new QuoteInvoiceError("This quote has already been invoiced.", 409);
  }

  // Atomically lock the quote to prevent double-click race conditions from
  // creating duplicate identical invoices.
  const lockedQuote = await SalesQuotation.findOneAndUpdate(
    { _id: quote._id, tenantId, convertedInvoiceId: null, $or: [{ isConverting: { $ne: true } }, { conversionStartedAt: { $lt: new Date(Date.now() - 120000) } }] },
    { $set: { isConverting: true, conversionStartedAt: new Date() } },
    { new: true },
  );

  if (!lockedQuote) {
    throw new QuoteInvoiceError("This quote is already being invoiced or has been invoiced.", 409);
  }

  try {
    await ensureLedgerStoreReady();
    // Pre-generate outside the transaction so Counter upserts don't conflict with retries.
    const existingDraft = await SalesInvoice.findOne({ tenantId, sourceQuoteId: quote._id }).select("number").lean<{ number?: string }>();
    const preNumber = existingDraft?.number || (await generateInvoiceNumber(tenantId)).number;

    let attempt = 0;
    const { invoice, updatedQuote } = await runFinancialTransaction(async (tx) => {
      const isRetry = attempt++ > 0;
      const session = tx?.session || undefined;
      let newlyCreatedInvoiceId: mongoose.Types.ObjectId | null = null;
      let inv: any = null;
      // Keep the caller's quote document on attempt 1 (matches existing callers/tests); reload only on transient retry.
      const freshQuote = isRetry
        ? await SalesQuotation.findOne({ _id: quote._id, tenantId }).session(tx?.session || null)
        : quote;
      if (!freshQuote) throw new QuoteInvoiceError("Quote not found.", 404);
      if (freshQuote.convertedInvoiceId) {
        const existing = await SalesInvoice.findOne({ _id: freshQuote.convertedInvoiceId, tenantId }).session(tx?.session || null);
        if (existing) return { invoice: existing, updatedQuote: freshQuote };
        throw new QuoteInvoiceError("This quote has already been invoiced.", 409);
      }

      try {
        // C-40: one transaction session can't run operations in parallel ("transaction number ... does not match").
        const org = await Organization.findOne({ subdomain: tenantId }).session(tx?.session || null).lean();
        const customer = await Customer.findOne({ _id: freshQuote.customerId, tenantId }).session(tx?.session || null).lean();
        const sellerState = org?.settings?.state;
        const placeOfSupply = (freshQuote as any).placeOfSupply || (customer as any)?.address_tab?.state_name;
        inv = await SalesInvoice.findOne({ tenantId, sourceQuoteId: freshQuote._id }).session(tx?.session || null);
        const number = inv?.number || preNumber;

        const tdsRate = freshQuote.taxes?.mode === "tds" ? freshQuote.taxes.rate : 0;
        const tcsRate = freshQuote.taxes?.mode === "tcs" ? freshQuote.taxes.rate : 0;
        const adjustment = Number(freshQuote.adjustment) || 0;
        // The quote's manual adjustment is part of its total but the invoice model
        // has no adjustment field — carry it as a non-taxable additional charge so
        // the invoice total matches the quote instead of silently drifting.
        const additionalCharges = adjustment ? [{ name: "Adjustment", amount: adjustment, isTaxable: false }] : [];

        const totals = computeInvoiceTotals({
          sellerState, placeOfSupply,
          lineItems: freshQuote.lineItems as any,
          itemLevelDiscountPercent: freshQuote.itemLevelDiscountPercent,
          extraDiscount: freshQuote.extraDiscount,
          extraDiscountMode: freshQuote.extraDiscountMode,
          additionalCharges,
          tdsRate,
          tcsRate,
        });

        // Quote line totals default to 0 and are never computed on the quote itself;
        // recompute so the invoice lines carry real totals.
        const lineItemsWithTotals = (freshQuote.lineItems as any[]).map((li, i) => ({
          ...(li.toObject ? li.toObject() : li),
          lineTotal: totals.computedLines[i]?.lineTotal ?? 0,
        }));

        if (!inv) {
          inv = new SalesInvoice({
            sourceQuoteId: freshQuote._id,
            placeOfSupply,
            tenantId,
            number,
            customerId: freshQuote.customerId,
            reference: freshQuote.reference,
            lineItems: lineItemsWithTotals,
            itemLevelDiscountPercent: freshQuote.itemLevelDiscountPercent,
            additionalCharges,
            extraDiscount: freshQuote.extraDiscount,
            extraDiscountMode: freshQuote.extraDiscountMode,
            taxableAmount: totals.taxableAmount,
            totalDiscount: totals.totalDiscount,
            totalAmount: totals.totalAmount,
            taxes: { tds: tdsRate, tcs: tcsRate, gstBreakup: totals.gstBreakup },
            status: SALES_INVOICE_STATUS.DRAFT,
            notes: freshQuote.customerNotes,
            terms: freshQuote.terms,
            createdBy: userId,
          });
          newlyCreatedInvoiceId = inv._id as mongoose.Types.ObjectId;
        } else {
          inv.placeOfSupply = placeOfSupply;
          inv.lineItems = lineItemsWithTotals;
          inv.additionalCharges = additionalCharges;
          inv.taxableAmount = totals.taxableAmount;
          inv.totalDiscount = totals.totalDiscount;
          inv.totalAmount = totals.totalAmount;
          inv.taxes = { tds: tdsRate, tcs: tcsRate, gstBreakup: totals.gstBreakup };
        }

        await inv.save({ session });

        try {
          await postSalesInvoiceJournal({
            invoice: inv,
            tenantId,
            createdBy: userId,
            idempotencyKey: `Q2C/${freshQuote._id}`,
            // C-40: the journal commits or rolls back with the invoice and quote; its event waits for the commit.
            tx,
            current: {
              taxableAmount: totals.taxableAmount,
              totalTax: totals.totalTax,
              tcsAmount: totals.tcsAmount,
              tdsAmount: totals.tdsAmount,
              cgst: totals.cgst, sgst: totals.sgst, igst: totals.igst,
            },
          });
        } catch (postingError: any) {
          // Let transient Mongo errors reach session.withTransaction so they retry instead of becoming a 400.
          if (tx && isTransientTxError(postingError)) throw postingError;
          throw new QuoteInvoiceError(postingError.message, 400);
        }

        inv.status = SALES_INVOICE_STATUS.SAVED;
        await inv.save({ session });

        freshQuote.status = QUOTE_STATUS.INVOICED;
        freshQuote.convertedInvoiceId = inv._id as any;
        freshQuote.isConverting = false;
        await freshQuote.save({ session });

        return { invoice: inv, updatedQuote: freshQuote };
      } catch (innerErr) {
        if (!tx && newlyCreatedInvoiceId) {
          // Compensating action when transactions are unavailable (non-prod standalone mongod).
          try {
            await SalesInvoice.deleteOne({ _id: newlyCreatedInvoiceId, tenantId, status: SALES_INVOICE_STATUS.DRAFT });
          } catch {
            // Best-effort compensation log
          }
        }
        throw innerErr;
      } finally {
        // Documents saved with the session keep a reference to it; callers save them again later (pipeline sync).
        inv?.$session(null);
        freshQuote.$session?.(null);
      }
    });

    quote.status = updatedQuote.status;
    quote.convertedInvoiceId = updatedQuote.convertedInvoiceId;
    quote.isConverting = false;
    return invoice;
  } catch (err: any) {
    await SalesQuotation.updateOne({ _id: quote._id, tenantId }, { $set: { isConverting: false } });
    throw err;
  }
}

export async function findQuote(tenantId: string, id: string) {
  return SalesQuotation.findOne({ _id: id, tenantId });
}
