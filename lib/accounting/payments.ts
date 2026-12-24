import type mongoose from "mongoose";
import Account from "@/models/finance/Account";
import Invoice from "@/models/finance/Invoice";
import Customer from "@/models/sales/Customer";
import type { IPayment, IPaymentPostedSnapshot } from "@/models/sales/Payment";
import {
  DOCUMENT_STATUS,
  PAYMENT_STATE,
  VOUCHER_TYPE,
  type PaymentState,
} from "@/lib/constants/statuses";
import { createPostedJournalEntry, type PostingTx } from "@/lib/accounting/posting";
import { enqueueModuleEvent, toMinor } from "@/lib/events/outbox";
import { validateJournalLinesForPosting } from "@/lib/accounting/journal-validation";
import { assertTransactionNotLocked, lockModuleForMoveType } from "@/lib/accounting/transactionLock";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { documentFxRate, fxResultAccount, normalizeCurrency, paymentFxRate, PaymentValidationError } from "@/lib/accounting/fxRate";

type InvoiceDocument = InstanceType<typeof Invoice>;

export type PaymentPostingResult = {
  amountApplied: number;
  residual: number;
  paymentState: PaymentState;
  journalEntryId?: mongoose.Types.ObjectId;
};

function roundCurrency(value: number) {
  return Number(value.toFixed(2));
}

export function derivePaymentState({
  residual,
  total,
  dueDate,
}: {
  residual: number;
  total: number;
  dueDate?: Date;
}): PaymentState {
  if (residual <= 0.01) return PAYMENT_STATE.PAID;
  if (residual < total) return PAYMENT_STATE.PARTIAL;

  if (dueDate && dueDate.getTime() < Date.now()) {
    return PAYMENT_STATE.OVERDUE;
  }

  return PAYMENT_STATE.NOT_PAID;
}

export function getPaymentResidualForPosting({
  amountResidual,
  amountTotal,
  paymentState,
}: {
  amountResidual?: number;
  amountTotal: number;
  paymentState?: PaymentState;
}) {
  const total = roundCurrency(Number(amountTotal) || 0);
  const storedResidual = roundCurrency(
    Number(amountResidual ?? amountTotal) || 0,
  );

  if (
    paymentState !== PAYMENT_STATE.PAID &&
    storedResidual <= 0.01 &&
    total > 0
  ) {
    return total;
  }

  return storedResidual;
}

async function resolvePaymentAccount({
  tenantId,
  paymentAccountId,
  session = null,
}: {
  tenantId: string;
  paymentAccountId?: string;
  session?: mongoose.ClientSession | null;
}) {
  if (paymentAccountId) {
    const account = await Account.findOne({ _id: paymentAccountId, tenantId }).session(session);
    if (!account) {
      throw new Error("Payment account was not found for this tenant.");
    }
    return account;
  }

  return getRoleAccount(tenantId, "cash", { session });
}

async function resolveOpenItemAccount(
  invoice: any,
  tenantId: string,
  session: mongoose.ClientSession | null = null,
) {
  if (invoice.moveType === "out_invoice") {
    if (invoice.receivableAccountId) return invoice.receivableAccountId;

    const receivable = await getRoleAccount(tenantId, "ar_control", { session });

    invoice.receivableAccountId = receivable._id;
    return receivable._id;
  }

  if (invoice.moveType === "in_invoice") {
    if (invoice.payableAccountId) return invoice.payableAccountId;

    const payable = await getRoleAccount(tenantId, "ap_control", { session });

    invoice.payableAccountId = payable._id;
    return payable._id;
  }

  throw new Error("Payments are only supported for invoices and vendor bills.");
}

export { PaymentValidationError };

/**
 * What paying `amount` of a posted invoice or bill does (all of it when omitted): the balance left, the rupees its
 * receivable or payable falls by, the rupees the bank moves, and the realised exchange difference. Changes nothing.
 */
export function settlementOf(invoice: InvoiceDocument, amount?: number, paymentRate?: unknown) {
  const total = roundCurrency(Number(invoice.amountTotal) || 0);
  const currentResidual = getPaymentResidualForPosting({
    amountResidual: Number(invoice.amountResidual),
    amountTotal: total,
    paymentState: invoice.paymentState,
  });
  const currency = normalizeCurrency(invoice.currencyId);
  const symbol = currency === "INR" ? "₹" : `${currency} `;
  const requestedAmount =
    amount === undefined ? currentResidual : roundCurrency(Number(amount) || 0);
  if (requestedAmount <= 0) {
    throw new PaymentValidationError("Payment amount must be greater than zero.");
  }
  if (requestedAmount - currentResidual > 0.01) {
    throw new PaymentValidationError(
      `Payment amount ${symbol}${requestedAmount.toFixed(2)} exceeds the outstanding balance of ${symbol}${currentResidual.toFixed(2)}.`,
    );
  }

  const fxRate = documentFxRate(invoice);
  const settlementRate = paymentFxRate(invoice, paymentRate);
  const amountApplied = requestedAmount >= currentResidual - 0.01 ? currentResidual : requestedAmount;
  const residual = roundCurrency(currentResidual - amountApplied);
  const paymentState = derivePaymentState({
    residual,
    total,
    dueDate: invoice.dueDate,
  });
  const isCustomerReceipt = invoice.moveType === "out_invoice";

  // Relief is the fall in the balance's rupee value, so part payments always add up to what the document booked.
  const baseAmountApplied = roundCurrency(roundCurrency(currentResidual * fxRate) - roundCurrency(residual * fxRate));
  const bankAmount = settlementRate === fxRate ? baseAmountApplied : roundCurrency(amountApplied * settlementRate);
  const fxGain = roundCurrency(isCustomerReceipt ? bankAmount - baseAmountApplied : baseAmountApplied - bankAmount);
  return { isCustomerReceipt, amountApplied, residual, paymentState, baseAmountApplied, bankAmount, fxGain };
}

export type Settlement = ReturnType<typeof settlementOf>;

/** The document's own lines in a payment journal: its receivable or payable, then any realised exchange gain or loss. */
export async function settlementLines({ invoice, tenantId, settlement: s, label, session }: {
  invoice: InvoiceDocument;
  tenantId: string;
  settlement: Settlement;
  label: string;
  session: mongoose.ClientSession | null;
}) {
  const line = (accountId: any, text: string, debit: number, credit: number) => ({
    accountId, partnerId: invoice.partnerId, label: text, debit, credit, sourceDocument: invoice.name, sourceId: invoice._id,
  });
  const openItemAccountId = await resolveOpenItemAccount(invoice, tenantId, session);
  const lines = [line(openItemAccountId, label, s.isCustomerReceipt ? 0 : s.baseAmountApplied, s.isCustomerReceipt ? s.baseAmountApplied : 0)];
  if (s.fxGain !== 0) {
    const account = await fxResultAccount(tenantId, s.fxGain > 0, session);
    lines.push(line(account._id, `Realised exchange ${s.fxGain > 0 ? "gain" : "loss"} on ${invoice.name}`, s.fxGain < 0 ? -s.fxGain : 0, s.fxGain > 0 ? s.fxGain : 0));
  }
  return lines;
}

/** Writes the settlement onto the document; the caller saves it in the journal's transaction. */
export function applySettlement(invoice: InvoiceDocument, s: Settlement, paymentDate: Date, journalId: unknown) {
  invoice.paymentJournalIds = [...(invoice.paymentJournalIds ?? []), journalId as mongoose.Types.ObjectId];
  invoice.amountResidual = s.residual;
  invoice.paymentState = s.paymentState;
  if (s.paymentState === PAYMENT_STATE.PAID) invoice.paidDate = paymentDate;
}

export async function postInvoicePayment({
  invoice,
  tenantId,
  createdBy,
  amount,
  paymentDate = new Date(),
  paymentAccountId,
  reference,
  chequeNumber,
  paymentRate,
  tx = null,
}: {
  invoice: InvoiceDocument;
  tenantId: string;
  createdBy: string;
  amount?: number;
  paymentDate?: Date;
  paymentAccountId?: string;
  reference?: string;
  chequeNumber?: string;
  /** COR-18: the rate the bank used for a foreign document; the difference from the document's rate is a realised gain or loss. */
  paymentRate?: unknown;
  /** C-21: when given, the payment journal joins this transaction (the caller saves `invoice` in it too). */
  tx?: PostingTx | null;
}): Promise<PaymentPostingResult> {
  if (invoice.state !== DOCUMENT_STATUS.POSTED) {
    throw new Error("Invoice or bill must be posted before payment.");
  }

  const total = roundCurrency(Number(invoice.amountTotal) || 0);
  const currentResidual = getPaymentResidualForPosting({
    amountResidual: Number(invoice.amountResidual),
    amountTotal: total,
    paymentState: invoice.paymentState,
  });

  if (currentResidual <= 0.01) {
    invoice.amountResidual = 0;
    invoice.paymentState = PAYMENT_STATE.PAID;
    if (!invoice.paidDate) invoice.paidDate = paymentDate;

    return {
      amountApplied: 0,
      residual: 0,
      paymentState: PAYMENT_STATE.PAID,
    };
  }

  // The lock check below lets an unreadable date through.
  if (Number.isNaN(new Date(paymentDate).getTime())) throw new PaymentValidationError("Payment date is not a valid date.");

  // C-20: the payment journal is dated `paymentDate`; refuse it in a locked Sales (invoice) or Purchases (bill) period
  // before anything changes. The finance routes also check this up front, before posting the document itself.
  await assertTransactionNotLocked(tenantId, lockModuleForMoveType(invoice.moveType), paymentDate);

  const settlement = settlementOf(invoice, amount, paymentRate);
  const { isCustomerReceipt, amountApplied, residual, paymentState, baseAmountApplied, bankAmount } = settlement;
  const currency = normalizeCurrency(invoice.currencyId);
  const voucherType = isCustomerReceipt
    ? VOUCHER_TYPE.RECEIPT
    : VOUCHER_TYPE.PAYMENT;
  const session = tx?.session ?? null;
  const paymentAccount = await resolvePaymentAccount({
    tenantId,
    paymentAccountId,
    session,
  });
  const label = isCustomerReceipt
    ? `Customer receipt for ${invoice.name}`
    : `Vendor payment for ${invoice.name}`;

  // COR-18: the bank line keeps the foreign amount, so a revaluation knows what the account holds.
  const foreign = currency === "INR" ? {} : { currencyId: currency, amountCurrency: isCustomerReceipt ? amountApplied : -amountApplied };

  const bankLine = {
    accountId: paymentAccount._id as mongoose.Types.ObjectId,
    ...foreign,
    partnerId: invoice.partnerId,
    label,
    debit: isCustomerReceipt ? bankAmount : 0,
    credit: isCustomerReceipt ? 0 : bankAmount,
    sourceDocument: invoice.name,
    sourceId: invoice._id,
  };
  const [openLine, ...fxLines] = await settlementLines({ invoice, tenantId, settlement, label, session });
  const journalLines = isCustomerReceipt ? [bankLine, openLine, ...fxLines] : [openLine, bankLine, ...fxLines];
  const journalTotal = Math.max(bankAmount, baseAmountApplied);

  const journalEntry = await createPostedJournalEntry({
    tenantId,
    origin: isCustomerReceipt ? "sales" : "purchase",
    header: {
      date: paymentDate,
      ref: reference || `${invoice.name}:${voucherType}`,
      ...(chequeNumber?.trim() ? { chequeNumber: chequeNumber.trim() } : {}),
      journalType: "bank",
    },
    voucherType,
    lineIds: journalLines,
    totals: {
      amountUntaxed: journalTotal,
      amountTax: 0,
      amountTotal: journalTotal,
    },
    createdBy,
  }, tx);

  applySettlement(invoice, settlement, paymentDate, journalEntry._id);

  return {
    amountApplied,
    residual,
    paymentState,
    journalEntryId: journalEntry._id as mongoose.Types.ObjectId,
  };
}

// ============================================================
//  Sales / customer Payment GL posting
//
//  Reuses the exact same createPostedJournalEntry -> buildJournalEntryPayload
//  -> validateJournalLinesForPosting pipeline as postInvoicePayment above —
//  no parallel posting mechanism. Operates on the Sales module's `Payment`
//  model (distinct from the Finance `Invoice`/vendor-bill flow above).
// ============================================================

const POSTING_EPSILON = 0.005;

export interface CustomerPaymentSnapshot {
  /** Sum of payment.allocations[].amount — must equal the AR credit exactly (see consistency check in QA_GAP_REPORT §7). */
  allocatedTotal: number;
  /** payment.unusedAmount — the portion becoming/leaving Customer Advances. */
  unusedAmount: number;
  bankCharges: number;
  tdsAmount: number;
  // COR-18, foreign receipts only (see `receiptFx` in lib/sales/paymentAllocation.ts):
  /** Rate the bank used; rupee amounts and snapshots from before COR-18 have none (1). */
  exchangeRate?: number;
  /** Rupees the allocations relieve from receivables, at each invoice's booked rate. */
  allocatedInr?: number;
  /** Realised exchange gain (loss < 0) in rupees. */
  fxGainInr?: number;
}

const ZERO_PAYMENT_SNAPSHOT: CustomerPaymentSnapshot = {
  allocatedTotal: 0,
  unusedAmount: 0,
  bankCharges: 0,
  tdsAmount: 0,
};

async function resolveTdsReceiptAccount(tenantId: string, id: any, session: mongoose.ClientSession | null) {
  if (!id) return getRoleAccount(tenantId, "tds_receivable", { session });
  // A chosen TDS account: a legacy asset_current one, or one classed tax_input (ACC-08).
  const account = await Account.findOne({
    _id: id, tenantId, name: /TDS/i, $or: [{ account_type: "asset_current" }, { accountClass: "tax_input" }],
  }).session(session);
  if (!account) throw new Error("Choose a TDS receivable account for customer receipts.");
  return account;
}

async function resolveDepositAccountForPosting(
  tenantId: string,
  depositToAccountId: mongoose.Types.ObjectId | string | undefined,
  session: mongoose.ClientSession | null,
) {
  if (depositToAccountId) {
    const account = await Account.findOne({ _id: depositToAccountId, tenantId }).session(session);
    if (!account) {
      throw new Error("Deposit To account was not found for this tenant.");
    }
    return account;
  }
  return getRoleAccount(tenantId, "cash", { session });
}

/** The lines `postCustomerPaymentJournal` posts, or null when nothing changed since the last post. Writes no journal, so a preview shows exactly what will post. */
export async function customerPaymentLines({ payment, tenantId, current, invoiceNumbers = [], tx = null }: {
  payment: Pick<IPayment, "_id" | "customerId" | "paymentNumber" | "paymentDate" | "depositToAccountId" | "tdsAccountId" | "currencyId" | "postedSnapshot">;
  tenantId: string;
  current: CustomerPaymentSnapshot;
  invoiceNumbers?: string[];
  tx?: PostingTx | null;
}): Promise<{ lines: any[]; bankDr: number } | null> {
  const previous: CustomerPaymentSnapshot = payment.postedSnapshot || ZERO_PAYMENT_SNAPSHOT;

  // Every part is rounded to paise before the difference is taken, so a void reverses exactly what was posted.
  const inRupees = (s: CustomerPaymentSnapshot) => {
    const rate = s.exchangeRate ?? 1;
    const fx = s.fxGainInr ?? 0;
    return {
      alloc: roundCurrency(s.allocatedInr ?? s.allocatedTotal * rate),
      unused: roundCurrency(s.unusedAmount * rate),
      charges: roundCurrency(s.bankCharges * rate),
      tds: roundCurrency(s.tdsAmount * rate),
      gain: Math.max(fx, 0),
      loss: Math.min(fx, 0),
      units: s.allocatedTotal + s.unusedAmount - s.bankCharges - s.tdsAmount,
    };
  };
  const now = inRupees(current), before = inRupees(previous);
  const change = (key: keyof typeof now) => roundCurrency(now[key] - before[key]);
  const dAlloc = change("alloc"), dUnused = change("unused"), dCharges = change("charges"), dTds = change("tds");
  const dGain = change("gain"), dLoss = change("loss");

  if (
    Math.abs(dAlloc) < POSTING_EPSILON &&
    Math.abs(dUnused) < POSTING_EPSILON &&
    Math.abs(dCharges) < POSTING_EPSILON &&
    Math.abs(dTds) < POSTING_EPSILON &&
    Math.abs(dGain) < POSTING_EPSILON &&
    Math.abs(dLoss) < POSTING_EPSILON
  ) {
    return null; // idempotent no-op — nothing changed since the last post
  }

  // C-20: customer payments are "sales receipts" (Sales lock). Refused before anything is written; every caller deletes
  // the new payment or skips saving on a posting error. Edits and voids also check the original date in their route.
  await assertTransactionNotLocked(tenantId, "sales", payment.paymentDate || new Date());

  const bankDr = roundCurrency(dAlloc + dUnused + dGain + dLoss - dCharges - dTds);
  const needsBankCharges = Math.abs(dCharges) >= POSTING_EPSILON;
  const needsTds = Math.abs(dTds) >= POSTING_EPSILON;
  const needsAdvances = Math.abs(dUnused) >= POSTING_EPSILON;

  // Independent lookups (by _id and by account role): run concurrently outside a transaction, which cuts
  // ~6 round-trips to ~1 round-trip's worth of wall-clock time on the hot path of every payment posting.
  const session = tx?.session ?? null;
  const lookups = [
    () => Customer.findOne({ _id: payment.customerId, tenantId }).select("header.name header.displayName").lean(),
    () => resolveDepositAccountForPosting(tenantId, payment.depositToAccountId, session),
    () => (needsBankCharges ? getRoleAccount(tenantId, "bank_charges", { session }) : null),
    () => (needsTds ? resolveTdsReceiptAccount(tenantId, payment.tdsAccountId, session) : null),
    // REC-01a: receipts credit the same AR account sales invoices debit (both use the ar_control role).
    () => getRoleAccount(tenantId, "ar_control", { session }),
    () => (needsAdvances ? getRoleAccount(tenantId, "customer_advance", { session }) : null),
    () => (Math.abs(dGain) >= POSTING_EPSILON ? fxResultAccount(tenantId, true, session) : null),
    () => (Math.abs(dLoss) >= POSTING_EPSILON ? fxResultAccount(tenantId, false, session) : null),
  ] as const;
  // MA-1 (C-40 rule): while a transaction is open, run nothing concurrently.
  const [customer, depositAccount, bankChargesAccount, tdsAccount, receivableAccount, advancesAccount, gainAccount, lossAccount] = tx
    ? ([await lookups[0](), await lookups[1](), await lookups[2](), await lookups[3](), await lookups[4](), await lookups[5](), await lookups[6](), await lookups[7]()] as const)
    : await Promise.all([lookups[0](), lookups[1](), lookups[2](), lookups[3](), lookups[4](), lookups[5](), lookups[6](), lookups[7]()]);

  const customerName = (customer as any)?.header?.displayName || (customer as any)?.header?.name || "Customer";
  const narration = `Payment ${payment.paymentNumber} from ${customerName}${
    invoiceNumbers.length ? ` against ${invoiceNumbers.join(", ")}` : ""
  }`;

  const lines: any[] = [];
  const pushLine = (accountId: any, amount: number, label: string, foreign = {}) => {
    if (Math.abs(amount) < POSTING_EPSILON) return;
    lines.push({
      accountId,
      ...foreign,
      partnerId: payment.customerId,
      label,
      debit: amount > 0 ? roundCurrency(amount) : 0,
      credit: amount < 0 ? roundCurrency(-amount) : 0,
      sourceDocument: payment.paymentNumber,
      sourceId: payment._id,
    });
  };

  // COR-18: the bank line keeps the foreign amount, so a revaluation knows what the account holds.
  const currency = normalizeCurrency(payment.currencyId);
  pushLine(depositAccount._id, bankDr, narration, currency === "INR" ? {} : { currencyId: currency, amountCurrency: change("units") });
  if (bankChargesAccount) pushLine(bankChargesAccount._id, dCharges, `Bank charges — ${narration}`);
  if (tdsAccount) pushLine(tdsAccount._id, dTds, `TDS deducted — ${narration}`);
  pushLine(receivableAccount._id, -dAlloc, narration);
  if (advancesAccount) pushLine(advancesAccount._id, -dUnused, `Customer advance — ${narration}`);
  if (gainAccount) pushLine(gainAccount._id, -dGain, `Realised exchange gain — ${narration}`);
  if (lossAccount) pushLine(lossAccount._id, -dLoss, `Realised exchange loss — ${narration}`);

  const validationError = validateJournalLinesForPosting(lines);
  if (validationError) {
    throw new Error(validationError);
  }
  return { lines, bankDr };
}

/**
 * Posts (or reverses/reclasses) the General Ledger impact of a customer
 * Payment, by diffing its current allocation/charges/TDS state against the
 * snapshot last posted for it (`payment.postedSnapshot`).
 *
 * This single diff-based function naturally covers every scenario in one
 * formula rather than needing a separate code path per case:
 *   - Initial post (postedSnapshot absent, treated as all-zero): posts the
 *     full entry — Dr Deposit-To (net of charges/TDS) [+ Dr Bank Charges]
 *     [+ Dr TDS Receivable], Cr AR (= allocatedTotal exactly) [+ Cr Customer
 *     Advances for any unused/excess amount].
 *   - Excess later applied to a new invoice (allocatedTotal up, unusedAmount
 *     down by the same amount, nothing else changed): the bank-side deltas
 *     cancel out to zero, leaving a clean two-line reclass — Dr Customer
 *     Advances / Cr AR — with no new cash line, exactly matching real-world
 *     "apply existing credit" bookkeeping.
 *   - Void (current = all-zero): every delta is the negative of what was
 *     last posted, producing an exact mirror-image reversal entry. The
 *     original entry is never mutated — this always creates a new one.
 *   - No real change (e.g. re-saving with identical amounts, or a duplicate
 *     request): every delta is ~0, so this returns null and posts nothing —
 *     the idempotency guarantee.
 *
 * Derivation: given the identity (already enforced by
 * lib/sales/paymentAllocation.ts's validateAllocations) that
 *   amountReceived + tdsAmount + bankCharges = allocatedTotal + unusedAmount
 * the only way to give bankCharges and tdsAmount their own real debit lines
 * while keeping `Cr AR === allocatedTotal` exactly (required so the GL
 * control account matches the invoice subledger) and the entry balanced, is
 * Dr-Bank = (allocatedTotal + unusedAmount) − bankCharges − tdsAmount, i.e. amountReceived. Applying
 * this to *deltas* rather than absolute values is what makes every scenario
 * above fall out of one formula. Verified against the required conventions:
 * Dr Bank Charges/Cr nothing extra reduces the bank Dr line (rule 2); Dr TDS
 * Receivable funds AR relief instead of cash (rule 3); Dr/Cr Customer
 * Advances for excess and its later reclass (rules 4/6); pure Dr Bank / Cr
 * Customer Advances for a retainer with no allocations (rule 5).
 *
 * Mutates `payment.postedSnapshot` and appends to `payment.journalEntryIds`
 * on a successful post — the caller is responsible for `payment.save()`.
 * Never posts when the resulting entry would have zero net lines (draft
 * payments must call this with `current = ZERO_PAYMENT_SNAPSHOT`, which is a
 * no-op unless something was previously posted, in which case it reverses).
 */
export async function postCustomerPaymentJournal({
  payment,
  tenantId,
  createdBy,
  current,
  invoiceNumbers = [],
  tx = null,
  journalName,
  idempotency,
}: {
  payment: IPayment;
  tenantId: string;
  createdBy: string;
  current: CustomerPaymentSnapshot;
  invoiceNumbers?: string[];
  /** MA-1: when given, the receipt journal joins this transaction (events after commit). */
  tx?: PostingTx | null;
  /** MA-1: a fixed journal name, used as an idempotency key (journal names are unique per tenant). */
  journalName?: string;
  /** JRN-05: the request's key and content hash, so a repeated request finds this journal instead of posting again. */
  idempotency?: { idempotencyKey: string; payloadHash: string };
}): Promise<mongoose.Types.ObjectId | null> {
  const built = await customerPaymentLines({ payment, tenantId, current, invoiceNumbers, tx });
  if (!built) return null;
  const { lines, bankDr } = built;

  const journalEntry = await createPostedJournalEntry(
    {
      tenantId,
      origin: "sales",
      header: {
        ...(journalName ? { name: journalName } : {}),
        date: payment.paymentDate,
        ref: payment.paymentNumber,
        ...(payment.chequeNumber?.trim() ? { chequeNumber: payment.chequeNumber.trim() } : {}),
        journalType: "bank",
      },
      voucherType: VOUCHER_TYPE.RECEIPT,
      lineIds: lines,
      createdBy,
      ...idempotency,
    },
    tx,
  );

  // EVT-02 (D32): the receipt event joins the journal's transaction.
  await enqueueModuleEvent(tenantId, "sales.payment.posted", journalEntry._id, {
    documentId: payment._id, documentNumber: payment.paymentNumber, journalEntryId: journalEntry._id, amountMinor: toMinor(bankDr),
  }, tx?.session);
  payment.postedSnapshot = current as IPaymentPostedSnapshot;
  payment.journalEntryIds = [...(payment.journalEntryIds || []), journalEntry._id as mongoose.Types.ObjectId];

  return journalEntry._id as mongoose.Types.ObjectId;
}
