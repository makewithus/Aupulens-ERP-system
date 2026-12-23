/** The Record Payment screen's money rules (F49). A payment is in one currency; the server checks the same in `receiptFx`. */
export interface PayableInvoice {
  _id: string;
  currencyId?: string;
  totalAmount: number;
  payments?: { amount: number }[];
}

export const currencyOf = (doc: { currencyId?: string }) => String(doc.currencyId || "INR").toUpperCase();

export const amountDue = (inv: PayableInvoice) =>
  Math.max(0, Number(inv.totalAmount) - (inv.payments || []).reduce((acc, p) => acc + (Number(p.amount) || 0), 0));

/** Spreads the money over the invoices of that currency in list order, the invoice the user came from first. */
export function autoApply(invoices: PayableInvoice[], currency: string, amount: number, firstId = ""): Record<string, string> {
  const applied: Record<string, string> = {};
  let remaining = amount;
  const own = invoices.filter((inv) => currencyOf(inv) === currency);
  for (const inv of [...own.filter((i) => i._id === firstId), ...own.filter((i) => i._id !== firstId)]) {
    const take = Math.min(amountDue(inv), remaining);
    if (take > 0) applied[inv._id] = take.toFixed(2);
    remaining -= take;
  }
  return applied;
}

/** The day's rate is always asked for: the invoice's own rate would hide the exchange gain or loss. Only BTN is pegged at 1. */
export function paymentRateProblem(currency: string, typed: string): string | null {
  if (currency === "INR") return null;
  const rate = Number(typed);
  return rate > 0 && Number.isFinite(rate) && (rate !== 1 || currency === "BTN") ? null : `Enter a valid ${currency} exchange rate for this payment.`;
}
