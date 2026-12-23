/**
 * MA-1: payments entered on the invoice form ("+ Split Payment"). Each new row becomes a real customer Payment with
 * its receipt journal, in the invoice's transaction. Stored `payments[]` rows are server-owned and never taken from
 * the client. Design and decisions: docs/sales/MA-1_SPLIT_PAYMENT_INTEGRITY_DESIGN.md (D-16).
 *
 * Idempotency: each new row carries the client's `clientRowId`, and its receipt journal is named
 * `RCPT/<clientRowId>`. Journal names are unique per tenant (JournalEntry index), so a retried or double-submitted
 * row can never post twice: a row whose journal already exists is a replay and is skipped.
 */
import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import JournalEntry from "@/models/finance/JournalEntry";
import Payment from "@/models/sales/Payment";
import { FinancialTransactionError } from "@/lib/accounting/financialTransaction";
import { bankCashFilter } from "@/lib/accounting/bankAccounts";
import { normalizeCurrency } from "@/lib/accounting/fxRate";
import type { PostingTx } from "@/lib/accounting/posting";
import { recordInvoicePayment } from "@/lib/sales/paymentAllocation";

export interface NewSplitPayment {
  clientRowId: string;
  amount: number;
  date: Date;
  mode: string;
  notes?: string;
  depositToAccountId: string;
  /** COR-18: the bank's rate for a foreign invoice; without it the invoice's own rate applies. */
  exchangeRate?: unknown;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ROWS = 20;
const round2 = (value: number) => Math.round(value * 100) / 100;

export const receiptJournalName = (clientRowId: string) => `RCPT/${clientRowId.toLowerCase()}`;
export const paidTotal = (payments: { amount: number }[] = []) => round2(payments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0));

/**
 * A concurrent request that committed the same receipt first makes this one's journal insert fail with a duplicate
 * key (not a transient error, so the transaction isn't retried). Running the operation once more reads the committed
 * journal and treats the row as a replay.
 */
export async function retryOnDuplicateJournalName<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error: any) {
    if (error?.code === 11000 && error?.keyPattern?.["header.name"]) return operation();
    throw error;
  }
}

/** Validates the request's `newPayments`. Returns the rows, or a message for a 400. */
export function parseNewPayments(raw: unknown): { rows: NewSplitPayment[] } | { error: string } {
  if (raw === undefined || raw === null) return { rows: [] };
  if (!Array.isArray(raw)) return { error: "newPayments must be a list." };
  if (raw.length > MAX_ROWS) return { error: `At most ${MAX_ROWS} payments can be added at once.` };
  const rows: NewSplitPayment[] = [];
  const seen = new Set<string>();
  for (const item of raw as any[]) {
    const clientRowId = typeof item?.clientRowId === "string" ? item.clientRowId.toLowerCase() : "";
    if (!UUID.test(clientRowId)) return { error: "Each new payment needs a valid clientRowId. Refresh the page and try again." };
    if (seen.has(clientRowId)) return { error: "A payment row was sent twice." };
    seen.add(clientRowId);
    const amount = Number(item.amount);
    if (!Number.isFinite(amount) || amount <= 0) return { error: "Each payment amount must be greater than 0." };
    const date = item.date ? new Date(item.date) : new Date();
    if (Number.isNaN(date.getTime())) return { error: "Each payment needs a valid date." };
    const mode = typeof item.mode === "string" && item.mode.trim() ? item.mode.trim().slice(0, 50) : "";
    if (!mode) return { error: "Each payment needs a mode." };
    const depositToAccountId = typeof item.depositToAccountId === "string" ? item.depositToAccountId : "";
    if (!mongoose.isValidObjectId(depositToAccountId)) return { error: "Each payment needs a Deposit To account." };
    const notes = typeof item.notes === "string" && item.notes.trim() ? item.notes.trim().slice(0, 500) : undefined;
    rows.push({ clientRowId, amount: round2(amount), date, mode, notes, depositToAccountId, exchangeRate: item.exchangeRate });
  }
  return { rows };
}

/**
 * Every Deposit To account must be this workspace's bank or cash account (D-16.3): the same rule as the
 * `/api/accounting/accounts?type=bank` picker, so a new company's own bank account qualifies too.
 */
export async function depositAccountError(tenantId: string, rows: NewSplitPayment[]): Promise<string | null> {
  const ids = [...new Set(rows.map((row) => row.depositToAccountId))];
  if (!ids.length) return null;
  const found = await Account.countDocuments({
    _id: { $in: ids },
    tenantId,
    ...(await bankCashFilter(tenantId)),
  });
  return found === ids.length ? null : "Deposit To must be one of this workspace's bank or cash accounts.";
}

/**
 * Inside the invoice's transaction: skips rows already recorded (replays), refuses an overpayment against the
 * invoice as stored now, then records each remaining row. `invoice` must have been read in `tx`; the caller saves
 * it and recomputes its status.
 */
export async function applyNewSplitPayments(params: {
  tenantId: string;
  invoice: any;
  rows: NewSplitPayment[];
  createdBy: string;
  tx: PostingTx | null;
}): Promise<{ recorded: number; replayed: number }> {
  const { tenantId, invoice, rows, createdBy, tx } = params;
  const session = tx?.session ?? null;
  const pending: NewSplitPayment[] = [];
  let replayed = 0;

  for (const row of rows) {
    const journal: any = await JournalEntry.findOne({ tenantId, "header.name": receiptJournalName(row.clientRowId) }, "lineIds.sourceId").session(session).lean();
    if (!journal) {
      pending.push(row);
      continue;
    }
    const paymentId = journal.lineIds?.find((line: any) => line.sourceId)?.sourceId;
    const payment: any = paymentId ? await Payment.findOne({ _id: paymentId, tenantId }, "allocations").session(session).lean() : null;
    const sameInvoice = payment?.allocations?.some((allocation: any) => String(allocation.invoiceId) === String(invoice._id));
    if (!sameInvoice) {
      throw new FinancialTransactionError("This payment was already recorded on another invoice. Refresh and check before saving again.", 409);
    }
    replayed += 1;
  }

  if (!pending.length) return { recorded: 0, replayed };

  const outstanding = round2(Number(invoice.totalAmount) - paidTotal(invoice.payments));
  const requested = round2(pending.reduce((sum, row) => sum + row.amount, 0));
  if (requested - outstanding > 0.005) {
    const currency = normalizeCurrency(invoice.currencyId);
    const symbol = currency === "INR" ? "₹" : `${currency} `;
    throw new FinancialTransactionError(
      `This invoice has ${symbol}${Math.max(0, outstanding).toFixed(2)} outstanding, but ${symbol}${requested.toFixed(2)} of payments were added. Record an advance through Payments instead.`,
      400,
    );
  }

  for (const row of pending) {
    await recordInvoicePayment({
      tenantId,
      customerId: String(invoice.customerId),
      invoice,
      amount: row.amount,
      createdBy,
      paymentDate: row.date,
      mode: row.mode,
      depositToAccountId: row.depositToAccountId,
      exchangeRate: row.exchangeRate,
      entryNotes: row.notes,
      journalName: receiptJournalName(row.clientRowId),
      tx,
    });
  }
  return { recorded: pending.length, replayed };
}
