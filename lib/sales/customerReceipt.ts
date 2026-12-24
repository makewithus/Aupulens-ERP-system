/** One customer receipt: the check of the invoices it pays and the write. Used by the Sales payments route and the New screen (JRN-05). */
import type mongoose from "mongoose";
import Payment from "@/models/sales/Payment";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { FinancialTransactionError } from "@/lib/accounting/financialTransaction";
import { postCustomerPaymentJournal } from "@/lib/accounting/payments";
import type { PostingTx } from "@/lib/accounting/posting";
import { applyAllocationsToInvoices, receiptFx, sumAllocations, validateAllocationAmounts, type AllocationInput } from "@/lib/sales/paymentAllocation";
import { SALES_INVOICE_STATUS } from "@/lib/constants/statuses";

export type ReceiptCheck = { invoices: any[]; problem: string | null; fx?: Awaited<ReturnType<typeof receiptFx>> };

/** Reads the invoices (in the transaction when given) and says why they cannot take this receipt, or its currency and rate. */
export async function checkReceipt(
  { tenantId, customerId, allocations, tdsAmount, currencyId, exchangeRate }: {
    tenantId: string; customerId: string; allocations: AllocationInput[]; tdsAmount: number; currencyId?: unknown; exchangeRate?: unknown;
  },
  session: mongoose.ClientSession | null = null,
): Promise<ReceiptCheck> {
  const invoiceIds = allocations.map((a) => a.invoiceId);
  const invoices: any[] = !allocations.length ? [] : await (SalesInvoice as any)
    .find({ _id: { $in: invoiceIds }, tenantId, customerId }, null, { session })
    .select("_id number status totalAmount payments taxes currencyId exchangeRate")
    .lean();
  if (new Set(invoiceIds).size !== invoiceIds.length || invoices.length !== invoiceIds.length) {
    return { invoices, problem: "Select each invoice once and only for this customer." };
  }
  if (tdsAmount > 0 && invoices.some((inv: any) => Number(inv.taxes?.tds) > 0)) {
    return { invoices, problem: "TDS is already recorded on an allocated invoice. Record its net balance without additional TDS." };
  }
  const blocked = invoices.find((inv: any) => inv.status === SALES_INVOICE_STATUS.DRAFT || inv.status === SALES_INVOICE_STATUS.CANCELLED);
  if (blocked) return { invoices, problem: `Invoice ${blocked.number} is ${blocked.status} and cannot receive a payment.` };
  try {
    validateAllocationAmounts(allocations, invoices);
    // COR-18: one currency per payment, at the bank's rate; a foreign receipt without a usable rate is refused.
    return { invoices, problem: null, fx: await receiptFx({ tenantId, invoices, allocations, currencyId, exchangeRate }) };
  } catch (e: any) {
    return { invoices, problem: e.message as string };
  }
}

/** Payment, its journal and the invoice rows. Pass the check made in the same `tx`, so a concurrent receipt cannot pay twice. */
export async function postReceipt({ tenantId, createdBy, fields, check, tx, onCreated, idempotency }: {
  tenantId: string;
  createdBy: string;
  fields: Record<string, any>;
  check: ReceiptCheck;
  tx: PostingTx | null;
  onCreated?: (payment: any) => void;
  idempotency?: { idempotencyKey: string; payloadHash: string };
}): Promise<any> {
  const { invoices, problem, fx } = check;
  if (problem || !fx) throw new FinancialTransactionError(problem ?? "The invoices could not be checked.", 400);
  const { allocations, unusedAmount, bankCharges, tdsAmount } = fields;
  const doc = { ...fields, currencyId: fx.currencyId, exchangeRate: fx.exchangeRate };
  const payment: any = tx ? (await Payment.create([doc], { session: tx.session }))[0] : await Payment.create(doc);
  onCreated?.(payment);
  await postCustomerPaymentJournal({
    payment,
    tenantId,
    createdBy,
    current: { allocatedTotal: sumAllocations(allocations), unusedAmount, bankCharges, tdsAmount, ...fx.snapshot },
    invoiceNumbers: invoices.map((inv) => inv.number),
    tx,
    idempotency,
  });
  await payment.save(tx ? { session: tx.session } : {});
  if (allocations.length) {
    await applyAllocationsToInvoices({
      tenantId, paymentId: String(payment._id), paymentNumber: payment.paymentNumber, paymentDate: payment.paymentDate, mode: payment.mode, allocations, tx,
    });
  }
  return payment;
}
