import mongoose from "mongoose";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Payment from "@/models/sales/Payment";
import { resolveInvoiceStatus } from "@/lib/sales/invoiceStatus";
import { generatePaymentNumber } from "@/lib/sales/paymentNumbering";
import { postCustomerPaymentJournal, type CustomerPaymentSnapshot } from "@/lib/accounting/payments";
import { documentFxRate, normalizeCurrency, PaymentValidationError, paymentFxRate, resolveFxRate } from "@/lib/accounting/fxRate";
import type { PostingTx } from "@/lib/accounting/posting";
import { PAYMENT_STATUS, PAYMENT_TYPE, SALES_INVOICE_STATUS, TRANSACTION_LOCK_MODULE } from "@/lib/constants/statuses";
import { assertTransactionNotLocked } from "@/lib/accounting/transactionLock";
import { advanceSaleOrderOnInvoicePaid } from "@/lib/sales/q2cSync";

// The core relational behavior of the Payments module: applying a payment's
// allocations to the invoices it's paying off, and cleanly reversing that on
// void/edit. Kept in one place (rather than inlined in the route handlers)
// since it's the most bug-prone piece per the spec and the one place tests
// target directly.
//
// Caller must have already called connectDB().

export interface AllocationInput {
  invoiceId: string;
  amount: number;
}

/** Sum of allocation amounts, defensive against non-numeric input. */
export function sumAllocations(allocations: AllocationInput[]): number {
  return allocations.reduce((acc, a) => acc + (Number(a.amount) || 0), 0);
}

/**
 * Validates that allocations are well-formed and don't exceed the amount
 * actually available to apply. COR-01: the amount received is what reached
 * the bank, so bank + TDS + bank charges clears the invoice. Throws with a
 * user-facing message on violation.
 */
export function validateAllocations(
  allocations: AllocationInput[],
  amountReceived: number,
  bankCharges: number,
  tdsAmount: number,
): number {
  const netAvailable = Math.max(0, amountReceived + tdsAmount + bankCharges);
  const totalApplied = sumAllocations(allocations);
  if (totalApplied - netAvailable > 0.005) {
    throw new Error("Total applied payment cannot exceed the amount received plus TDS and bank charges.");
  }
  for (const a of allocations) {
    if (!a.invoiceId) throw new Error("Each allocation row requires an invoice.");
    if (Number(a.amount) < 0) throw new Error("Applied amounts cannot be negative.");
  }
  return Math.max(0, netAvailable - totalApplied); // unusedAmount
}

/**
 * Guards against allocating more than an invoice's actual remaining
 * balance. Nothing previously checked this server-side — the "Amount Due"
 * column on the Record Payment form is computed from a snapshot fetched
 * once on page load (components/sales/payments/PaymentForm.tsx), so a
 * second submission against the same invoice (double-click, browser
 * back+resubmit, a second tab, or the Receivables list simply not having
 * been refreshed since an earlier payment) was silently accepted in full —
 * that's the root cause of "the same invoice shows again and the payment
 * gets recorded twice." Throws with a user-facing message on violation;
 * caller is responsible for fetching invoices with `totalAmount` and
 * `payments` selected.
 */
export function validateAllocationAmounts(
  allocations: AllocationInput[],
  invoices: { _id: any; number: string; totalAmount: number; payments?: { amount: number }[]; currencyId?: string }[],
): void {
  const byId = new Map(invoices.map((inv) => [String(inv._id), inv]));
  for (const alloc of allocations) {
    const invoice = byId.get(String(alloc.invoiceId));
    if (!invoice) continue; // missing/wrong-tenant invoices are rejected separately by the caller
    const paidSoFar = (invoice.payments || []).reduce((acc, p) => acc + (Number(p.amount) || 0), 0);
    const due = Math.max(0, Number(invoice.totalAmount) - paidSoFar);
    if (Number(alloc.amount) - due > 0.005) {
      const currency = normalizeCurrency(invoice.currencyId);
      const symbol = currency === "INR" ? "₹" : `${currency} `;
      throw new Error(
        `Invoice ${invoice.number} only has ${symbol}${due.toFixed(2)} outstanding, but ${symbol}${Number(alloc.amount).toFixed(2)} was applied to it. It may have already been paid by an earlier submission — refresh and try again.`,
      );
    }
  }
}

type FxInvoice = { _id: any; number: string; totalAmount: number; payments?: { amount: number; paymentId?: any }[]; currencyId?: string; exchangeRate?: number };
const paise2 = (n: number) => Number(n.toFixed(2));

/**
 * COR-18: the currency and rate of a customer receipt, and what it means in rupees. The amounts are in the invoices'
 * currency (one per payment; a receipt with no invoice uses the given one). Each allocation relieves the fall in that
 * invoice's rupee balance at its booked rate, so part payments add up to what the invoice booked; the difference to
 * the bank's rate is a realised gain or loss. `snapshot` goes into the posted snapshot (empty for rupees).
 * `paymentId`: a payment being edited, whose own rows don't count as paid.
 */
export async function receiptFx(params: {
  tenantId: string;
  invoices: FxInvoice[];
  allocations: AllocationInput[];
  currencyId?: unknown;
  exchangeRate?: unknown;
  paymentId?: unknown;
}): Promise<{ currencyId: string; exchangeRate: number; snapshot: Pick<CustomerPaymentSnapshot, "exchangeRate" | "allocatedInr" | "fxGainInr"> }> {
  const { tenantId, invoices, allocations, exchangeRate: given } = params;
  if (!invoices.length) {
    const fx = await resolveFxRate(tenantId, params.currencyId, given);
    return { ...fx, snapshot: fx.currencyId === "INR" ? {} : { exchangeRate: fx.exchangeRate } };
  }
  const currency = normalizeCurrency(invoices[0].currencyId);
  if (invoices.some((inv) => normalizeCurrency(inv.currencyId) !== currency)) {
    throw new PaymentValidationError("Allocate invoices in one currency per payment.");
  }
  if (params.currencyId && normalizeCurrency(params.currencyId) !== currency) {
    throw new PaymentValidationError(`This payment is in ${normalizeCurrency(params.currencyId)}, but the invoices are in ${currency}.`);
  }
  if (currency === "INR") return { currencyId: currency, exchangeRate: 1, snapshot: {} };

  const noRate = given === undefined || given === null || given === "";
  if (noRate && new Set(invoices.map(documentFxRate)).size > 1) {
    throw new PaymentValidationError(`Enter the ${currency} exchange rate for this payment: the invoices were booked at different rates.`);
  }
  const exchangeRate = paymentFxRate(invoices[0], given);
  let allocatedInr = 0;
  let fxGainInr = 0;
  for (const { invoiceId, amount } of allocations) {
    const invoice = invoices.find((inv) => String(inv._id) === String(invoiceId));
    if (!invoice) continue; // refused by the caller
    const booked = documentFxRate(invoice);
    const paid = (invoice.payments ?? []).reduce((sum, p) => (params.paymentId && String(p.paymentId) === String(params.paymentId) ? sum : sum + (Number(p.amount) || 0)), 0);
    const due = paise2(Number(invoice.totalAmount) - paid);
    const relief = paise2(paise2(due * booked) - paise2(paise2(due - Number(amount)) * booked));
    allocatedInr = paise2(allocatedInr + relief);
    if (exchangeRate !== booked) fxGainInr = paise2(fxGainInr + paise2(Number(amount) * exchangeRate) - relief);
  }
  return { currencyId: currency, exchangeRate, snapshot: { exchangeRate, allocatedInr, fxGainInr } };
}

/**
 * Pushes one payment entry per allocation onto the corresponding invoice's
 * legacy `payments[]` subdocument (tagged with paymentId so it can be found
 * again on reversal) and re-derives that invoice's status — this is what
 * keeps pre-existing invoice-status logic and any other reader of
 * SalesInvoice.payments correct without a schema migration.
 */
export async function applyAllocationsToInvoices(params: {
  tenantId: string;
  paymentId: string;
  paymentNumber: string;
  paymentDate: Date;
  mode: string;
  allocations: AllocationInput[];
  tx?: PostingTx | null;
}): Promise<void> {
  const { tenantId, paymentId, paymentNumber, paymentDate, mode, allocations, tx = null } = params;

  for (const alloc of allocations) {
    if (!alloc.amount) continue;
    const invoice = await (SalesInvoice as any).findOne({ _id: alloc.invoiceId, tenantId }, null, { session: tx?.session ?? null });
    if (!invoice) continue; // invoice may have been deleted since the form loaded; skip rather than fail the whole payment

    invoice.payments.push({
      amount: Number(alloc.amount),
      date: paymentDate,
      mode,
      notes: `Payment ${paymentNumber}`,
      paymentId,
    });
    invoice.status = resolveInvoiceStatus({
      requestedStatus: invoice.status,
      totalAmount: invoice.totalAmount,
      payments: invoice.payments,
      markedFullyPaid: invoice.markedFullyPaid,
      dueDate: invoice.dueDate,
    });
    await invoice.save(tx ? { session: tx.session } : {});

    if (invoice.status === SALES_INVOICE_STATUS.PAID) {
      // C-46: inside a transaction, only after commit, so an aborted attempt never advances the sale order.
      const advance = () => advanceSaleOrderOnInvoicePaid(tenantId, invoice._id);
      if (tx) tx.afterCommit.push(advance);
      else await advance();
    }
  }
}

/**
 * Reverses everything applyAllocationsToInvoices did for a given payment:
 * pulls its tagged entries back out of every invoice's payments[] and
 * re-derives status. Used by void and by edit-then-resave.
 */
export async function reverseAllocationsOnInvoices(tenantId: string, paymentId: string, tx: PostingTx | null = null): Promise<void> {
  // C-46b: sequential reads/writes on the transaction session when given (never parallel on one session).
  const invoices = await (SalesInvoice as any).find({ tenantId, "payments.paymentId": paymentId }, null, { session: tx?.session ?? null });

  for (const invoice of invoices) {
    invoice.payments = invoice.payments.filter((p: any) => String(p.paymentId || "") !== String(paymentId));
    invoice.status = resolveInvoiceStatus({
      requestedStatus: invoice.status,
      totalAmount: invoice.totalAmount,
      payments: invoice.payments,
      markedFullyPaid: invoice.markedFullyPaid,
      dueDate: invoice.dueDate,
    });
    await invoice.save(tx ? { session: tx.session } : {});
  }
}

/**
 * Auto-records a real, GL-correct Payment when an invoice is marked fully
 * paid (InvoiceForm.tsx's "Mark as fully paid" checkbox) without enough
 * real payments to actually cover it.
 *
 * Previously `markedFullyPaid` was purely cosmetic: it only flipped
 * `invoice.status` to "paid" (lib/sales/invoiceStatus.ts), with no Payment
 * record and no GL entry at all. Since Accounts Receivable is debited in
 * full when an invoice is posted (postSalesInvoiceJournal) regardless of
 * payment status, that left AR permanently overstated — and if the
 * customer separately had unapplied advance credit sitting in Customer
 * Advances (2150) that a user meant to apply here instead of ticking this
 * box, that credit was stranded there forever, matching the reported "due
 * cleared but still shows under Customer Advances" symptom. Confirmed live:
 * 11 existing invoices had markedFullyPaid=true with $0 or partial real
 * payments backing them.
 *
 * Creates a genuine Payment (mode "Marked as Fully Paid", fully allocated
 * to this invoice, using the tenant's default deposit account) through the
 * same tested `postCustomerPaymentJournal` pipeline every other payment
 * uses, and pushes the matching entry onto `invoice.payments[]` — so AR is
 * actually relieved and the invoice's own due-amount stays consistent.
 * Caller is responsible for rolling this back (delete the Payment + its
 * journalEntryIds) if anything later in the same request fails, the same
 * way the invoice routes already roll back invoice-level GL postings.
 */
export async function settleInvoiceShortfallWithSystemPayment(params: {
  tenantId: string;
  customerId: string;
  invoice: any;
  amount: number;
  createdBy: string;
  paymentDate?: Date;
  tx?: PostingTx | null;
}): Promise<{ paymentId: mongoose.Types.ObjectId; journalEntryIds: mongoose.Types.ObjectId[] }> {
  const { invoice } = params;
  // No Deposit To: posts to the tenant's default cash account (POS and "Mark as fully paid", owner decision D-16.2).
  return recordInvoicePayment({
    ...params,
    mode: "Marked as Fully Paid",
    paymentNotes: `Auto-recorded because invoice ${invoice.number} was marked fully paid without a matching payment.`,
    entryNotes: "Auto-recorded (invoice marked fully paid)",
  });
}

/**
 * MA-1: records one real, fully allocated customer Payment against `invoice` — Payment, receipt journal
 * (Dr deposit, Cr receivable) and the invoice's `payments[]` row tagged with `paymentId` — in `tx` when given.
 * The caller saves the invoice and recomputes its status. The payment number comes from the shared counter,
 * which never joins the transaction (an aborted attempt leaves a gap; owner decision D-16.4).
 */
export async function recordInvoicePayment(params: {
  tenantId: string;
  customerId: string;
  invoice: any;
  amount: number;
  createdBy: string;
  paymentDate?: Date;
  mode: string;
  depositToAccountId?: string;
  paymentNotes?: string;
  entryNotes?: string;
  journalName?: string;
  exchangeRate?: unknown;
  tx?: PostingTx | null;
}): Promise<{ paymentId: mongoose.Types.ObjectId; journalEntryIds: mongoose.Types.ObjectId[] }> {
  const { tenantId, customerId, invoice, amount, createdBy, paymentDate = new Date(), mode, depositToAccountId, journalName, tx = null } = params;
  const rounded = Math.round(amount * 100) / 100;
  const allocations = [{ invoiceId: String(invoice._id), amount: rounded }];
  const { snapshot, ...fx } = await receiptFx({ tenantId, invoices: [invoice], allocations, exchangeRate: params.exchangeRate });

  // C-20: refuse before a payment number is taken or a payment is created, so a locked period leaves nothing behind.
  await assertTransactionNotLocked(tenantId, TRANSACTION_LOCK_MODULE.SALES, paymentDate);

  const { number: paymentNumber } = await generatePaymentNumber(tenantId);
  const fields = {
    tenantId,
    customerId,
    paymentNumber,
    paymentDate,
    ...fx,
    amountReceived: rounded,
    bankCharges: 0,
    mode,
    ...(depositToAccountId ? { depositToAccountId } : {}),
    allocations: [{ invoiceId: invoice._id, amount: rounded }],
    unusedAmount: 0,
    status: PAYMENT_STATUS.PAID,
    paymentType: PAYMENT_TYPE.INVOICE_PAYMENT,
    notes: params.paymentNotes ?? `Recorded on invoice ${invoice.number}.`,
    createdBy,
  };
  const payment = tx ? (await Payment.create([fields], { session: tx.session }))[0] : await Payment.create(fields);

  await postCustomerPaymentJournal({
    payment,
    tenantId,
    createdBy,
    current: {
      allocatedTotal: rounded,
      unusedAmount: 0,
      bankCharges: 0,
      tdsAmount: 0,
      ...snapshot,
    },
    invoiceNumbers: [invoice.number],
    tx,
    journalName,
  });
  await payment.save(tx ? { session: tx.session } : {});

  invoice.payments.push({
    amount: rounded,
    date: paymentDate,
    mode,
    notes: params.entryNotes ?? `Payment ${paymentNumber}`,
    paymentId: payment._id,
  });

  return { paymentId: payment._id as mongoose.Types.ObjectId, journalEntryIds: payment.journalEntryIds || [] };
}
