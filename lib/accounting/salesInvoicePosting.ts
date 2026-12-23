import type mongoose from "mongoose";
import JournalEntry from "@/models/finance/JournalEntry";
import type { ISalesInvoice } from "@/models/sales/SalesInvoice";
import { createPostedJournalEntry, type PostingTx } from "@/lib/accounting/posting";
import { validateJournalLinesForPosting } from "@/lib/accounting/journal-validation";
import { VOUCHER_TYPE, TRANSACTION_LOCK_MODULE } from "@/lib/constants/statuses";
import { assertTransactionNotLocked } from "@/lib/accounting/transactionLock";
import { findRoleAccount, getRoleAccounts, type AccountRoleId } from "@/lib/accounting/accountRoles";
import { documentFxRate } from "@/lib/accounting/fxRate";
import { enqueueModuleEvent, toMinor } from "@/lib/events/outbox";

const POSTING_EPSILON = 0.005;

function roundCurrency(value: number) {
  return Number(value.toFixed(2));
}

export interface SalesInvoiceSnapshot {
  taxableAmount: number;
  totalTax: number;
  tcsAmount: number;
  tdsAmount: number;
  cgst?: number;
  sgst?: number;
  igst?: number;
  roundOffAmount?: number;
  exchangeRate?: number;
}

const ZERO_SNAPSHOT: SalesInvoiceSnapshot = { taxableAmount: 0, totalTax: 0, tcsAmount: 0, tdsAmount: 0 };

// ACC-08: GST output by head; gst_output holds legacy invoices whose tax was never split.
const GST_LABELS = { gst_output: "GST", gst_output_cgst: "CGST", gst_output_sgst: "SGST", gst_output_igst: "IGST" } as const;
type GstOutputRole = keyof typeof GST_LABELS;

/**
 * Posts (or reclasses/reverses) the General Ledger impact of a Sales
 * Invoice, by diffing its current { taxableAmount, totalTax, tcsAmount,
 * tdsAmount } against the snapshot last posted for it
 * (`invoice.postedSnapshot`) — the same diff-based pattern as
 * postCustomerPaymentJournal in lib/accounting/payments.ts, for the same
 * reason: one formula naturally covers initial post, edits (reclass), and
 * reversal (current = ZERO_SNAPSHOT when the invoice goes back to draft or
 * is cancelled) without a separate code path for each.
 *
 * Posts Dr Accounts Receivable (for the full invoice total this creates:
 * taxableAmount + totalTax + tcsAmount − tdsAmount, matching
 * SalesInvoice.totalAmount exactly) against Cr Revenue (taxableAmount),
 * Cr GST Output Tax Payable (totalTax), Cr TCS Payable (tcsAmount), and
 * Dr TDS Receivable (tdsAmount).
 *
 * TDS is booked as a receivable when issued. Payment routes prevent adding
 * it again for allocations to an invoice that already recorded TDS.
 * Component snapshots preserve CGST/SGST/IGST across edits and reversals;
 * snapshots from older invoices retain the combined GST ledger until reclassed.
 *
 * Mutates `invoice.postedSnapshot` and appends to `invoice.journalEntryIds`
 * on a successful post — the caller is responsible for `invoice.save()`.
 */
export async function postSalesInvoiceJournal({
  invoice,
  tenantId,
  createdBy,
  current,
  idempotencyKey,
  previousInvoiceDate,
  tx = null,
}: {
  invoice: ISalesInvoice & { _id: mongoose.Types.ObjectId };
  tenantId: string;
  createdBy: string;
  current: SalesInvoiceSnapshot;
  idempotencyKey?: string;
  /** The invoice date before this edit, when an edit may have moved it: a locked original period stays locked (C-20). */
  previousInvoiceDate?: Date | null;
  /** C-40: when given, the journal (and the idempotency lookup) join this transaction. */
  tx?: PostingTx | null;
}): Promise<mongoose.Types.ObjectId | null> {
  const previous: SalesInvoiceSnapshot = invoice.postedSnapshot || ZERO_SNAPSHOT;

  const currRate = documentFxRate(invoice);
  const prevRate = previous.exchangeRate ?? 1; // snapshots without a rate were booked in rupees
  // Each side is rounded to paise first, so a reversal takes out exactly what was posted.
  const deltaInr = (nowAmt: number, prevAmt: number) => roundCurrency(roundCurrency(nowAmt * currRate) - roundCurrency(prevAmt * prevRate));
  const posted = currRate === 1 ? current : { ...current, exchangeRate: currRate };

  if (idempotencyKey) {
    const existing = await JournalEntry.findOne({ tenantId, "header.name": idempotencyKey }).session(tx?.session ?? null);
    if (existing) {
      invoice.postedSnapshot = posted;
      invoice.journalEntryIds = [existing._id as mongoose.Types.ObjectId];
      return existing._id as mongoose.Types.ObjectId;
    }
  }
  const taxParts = (snapshot: SalesInvoiceSnapshot): Record<GstOutputRole, number> => {
    const cgst = roundCurrency(snapshot.cgst || 0);
    const sgst = roundCurrency(snapshot.sgst || 0);
    const igst = roundCurrency(snapshot.igst || 0);
    return {
      gst_output: roundCurrency((snapshot.totalTax || 0) - cgst - sgst - igst),
      gst_output_cgst: cgst,
      gst_output_sgst: sgst,
      gst_output_igst: igst,
    };
  };
  const nowTax = taxParts(current), oldTax = taxParts(previous);
  const taxDeltas = (Object.keys(nowTax) as GstOutputRole[]).map((role) => ({ role, amount: deltaInr(nowTax[role], oldTax[role]) }));
  const dTaxable = deltaInr(current.taxableAmount, previous.taxableAmount);
  const dTax = roundCurrency(taxDeltas.reduce((sum, d) => sum + d.amount, 0));
  const dTcs = deltaInr(current.tcsAmount, previous.tcsAmount);
  const dTds = deltaInr(current.tdsAmount, previous.tdsAmount);
  // COR-18: receivables hold the invoice total converted once (what ageing and receipts read); the paise the converted
  // parts differ from it go to rounding. In rupees there is nothing to convert, so this is the round-off alone.
  const total = (s: SalesInvoiceSnapshot) => roundCurrency(s.taxableAmount + s.totalTax + s.tcsAmount - s.tdsAmount + (s.roundOffAmount || 0));
  const dRound = currRate === 1 && prevRate === 1
    ? deltaInr(current.roundOffAmount || 0, previous.roundOffAmount || 0)
    : roundCurrency(deltaInr(total(current), total(previous)) - dTaxable - dTax - dTcs + dTds);

  if (
    Math.abs(dTaxable) < POSTING_EPSILON &&
    Math.abs(dTax) < POSTING_EPSILON &&
    Math.abs(dTcs) < POSTING_EPSILON &&
    Math.abs(dTds) < POSTING_EPSILON &&
    Math.abs(dRound) < POSTING_EPSILON &&
    taxDeltas.every((d) => Math.abs(d.amount) < POSTING_EPSILON)
  ) {
    return null; // idempotent no-op — nothing changed since the last post
  }

  // C-20: a posting, reclass or reversal dated in a locked Sales period is refused before anything is written. Every
  // caller already rolls back on a posting error (POST deletes the new invoice, PATCH never saves, quote conversion aborts).
  await assertTransactionNotLocked(tenantId, TRANSACTION_LOCK_MODULE.SALES, invoice.invoiceDate || new Date());
  if (previousInvoiceDate) await assertTransactionNotLocked(tenantId, TRANSACTION_LOCK_MODULE.SALES, previousInvoiceDate);

  const sign = invoice.isCreditNote ? -1 : 1;
  const narration = invoice.isCreditNote ? `Credit Note ${invoice.number}` : `Invoice ${invoice.number}`;
  const lines: any[] = [];
  const pushLine = (accountId: any, amount: number, label: string) => {
    if (Math.abs(amount) < POSTING_EPSILON) return;
    lines.push({
      accountId,
      partnerId: invoice.customerId,
      label,
      debit: amount > 0 ? roundCurrency(amount) : 0,
      credit: amount < 0 ? roundCurrency(-amount) : 0,
      sourceDocument: invoice.number,
      sourceId: invoice._id,
    });
  };

  const neededRoles: AccountRoleId[] = ["ar_control", "default_revenue"];
  for (const d of taxDeltas) if (Math.abs(d.amount) >= POSTING_EPSILON) neededRoles.push(d.role);
  if (Math.abs(dTcs) >= POSTING_EPSILON) neededRoles.push("tcs_payable");
  if (Math.abs(dTds) >= POSTING_EPSILON) neededRoles.push("tds_receivable");
  const accounts = await getRoleAccounts(tenantId, neededRoles, { session: tx?.session });
  const hasRoundOff = Math.abs(dRound) >= POSTING_EPSILON;
  const roundingAccount = hasRoundOff ? await findRoleAccount(tenantId, "rounding", { session: tx?.session, persist: false }) : null;

  const arDelta = roundCurrency(sign * (dTaxable + dTax + dTcs - dTds + dRound));
  pushLine(accounts.ar_control._id, arDelta, narration);

  pushLine(accounts.default_revenue._id, -sign * dTaxable, narration);
  if (hasRoundOff) {
    if (roundingAccount) {
      pushLine(roundingAccount._id, -sign * dRound, `Rounding off — ${narration}`);
    } else {
      console.warn(`[salesInvoicePosting] rounding role not set for tenant ${tenantId}; posting rounding to default_revenue (fallback until COA-05b)`);
      pushLine(accounts.default_revenue._id, -sign * dRound, `Rounding — ${narration}`);
    }
  }

  for (const d of taxDeltas) {
    if (Math.abs(d.amount) < POSTING_EPSILON) continue;
    pushLine(accounts[d.role]._id, -sign * d.amount, `${GST_LABELS[d.role]} — ${narration}`);
  }

  if (Math.abs(dTcs) >= POSTING_EPSILON) pushLine(accounts.tcs_payable._id, -sign * dTcs, `TCS collected — ${narration}`);
  if (Math.abs(dTds) >= POSTING_EPSILON) pushLine(accounts.tds_receivable._id, sign * dTds, `TDS deducted — ${narration}`);

  const validationError = validateJournalLinesForPosting(lines);
  if (validationError) {
    throw new Error(validationError);
  }

  const journalEntry = await createPostedJournalEntry({
    tenantId,
    origin: "sales",
    header: {
      name: idempotencyKey,
      date: invoice.invoiceDate || new Date(),
      ref: invoice.number,
      journalType: "sale",
    },
    voucherType: VOUCHER_TYPE.SALES,
    lineIds: lines,
    createdBy,
  }, tx);

  // EVT-02 (D32): in the posting's transaction; a reclass or reversal is its own event with a signed amount.
  await enqueueModuleEvent(tenantId, "sales.invoice.posted", journalEntry._id, {
    documentId: invoice._id, documentNumber: invoice.number, status: invoice.status, journalEntryId: journalEntry._id, amountMinor: toMinor(arDelta),
  }, tx?.session);

  invoice.postedSnapshot = posted;
  invoice.journalEntryIds = [...(invoice.journalEntryIds || []), journalEntry._id as mongoose.Types.ObjectId];

  return journalEntry._id as mongoose.Types.ObjectId;
}
