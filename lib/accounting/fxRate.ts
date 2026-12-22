/**
 * §61.14 #6: the one rate check for finance invoices and bills. INR documents use 1. Any other currency needs a real
 * rate: a missing one, or the 1 that used to be the stored default, is refused instead of booking USD 100 as ₹100.
 */
import type { ClientSession } from "mongoose";
import AccountingSettings from "@/models/finance/AccountingSettings";

/** A 400 the bill, invoice and payment routes return as is (re-exported by payments.ts). */
export class PaymentValidationError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "PaymentValidationError";
  }
}

export const normalizeCurrency = (currency: unknown) => String(currency || "INR").trim().toUpperCase();

/** The Bhutanese ngultrum is pegged 1:1 to the rupee; for every other currency a rate of 1 is the old default. */
const usableRate = (currency: string, rate: unknown) => {
  const n = Number(rate);
  return Number.isFinite(n) && n > 0 && (n !== 1 || currency === "BTN") ? n : null;
};

const rateRequired = (currency: string) =>
  new PaymentValidationError(`A positive exchange rate is required for ${currency} documents. Enter the rate, or set it in Currency settings.`);

/** The rate a stored document posts and pays at. */
export function documentFxRate(doc: { currencyId?: string | null; exchangeRate?: number | null }): number {
  const currency = normalizeCurrency(doc.currencyId);
  if (currency === "INR") return 1;
  const rate = usableRate(currency, doc.exchangeRate);
  if (rate === null) throw rateRequired(currency);
  return rate;
}

/** The currency and rate to store on create or edit: the given rate, else the company's rate in Currency settings, else 400. */
export async function resolveFxRate(tenantId: string, currencyId: unknown, given: unknown, session: ClientSession | null = null) {
  const currency = normalizeCurrency(currencyId);
  if (currency === "INR") return { currencyId: currency, exchangeRate: 1 };
  let rate = usableRate(currency, given);
  if (rate === null) {
    const settings = await AccountingSettings.findOne({ tenantId }, "currency.enabledCurrencies", { session }).lean<any>();
    rate = usableRate(currency, settings?.currency?.enabledCurrencies?.find((c: any) => c.code === currency)?.exchangeRate);
  }
  if (rate === null) throw rateRequired(currency);
  return { currencyId: currency, exchangeRate: rate };
}
