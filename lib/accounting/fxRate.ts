/**
 * §61.14 #6: the one rate check for finance invoices and bills. INR documents use 1. Any other currency needs a real
 * rate: a missing one, or the 1 that used to be the stored default, is refused instead of booking USD 100 as ₹100.
 */
import type { ClientSession } from "mongoose";
import Account from "@/models/finance/Account";
import { findRoleAccount } from "@/lib/accounting/accountRoles";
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

type FxDoc = { currencyId?: string | null; exchangeRate?: number | null };

/** For reading only: the rate the document's journal was booked at. An old foreign document with no rate was booked at 1. Posting uses `documentFxRate`. */
export const bookedRate = (doc: FxDoc) => (normalizeCurrency(doc.currencyId) === "INR" ? 1 : Number(doc.exchangeRate) > 0 ? Number(doc.exchangeRate) : 1);

/** A document-currency amount as the ledger holds it, in paise. Rounds exactly as the postings do (`toFixed(2)` on the product), so a balance read here never sits a paisa off its control account. */
export const inrMinor = (doc: FxDoc, amount: unknown) => Math.round(Number(((Number(amount) || 0) * bookedRate(doc)).toFixed(2)) * 100);

/** `inrMinor` in rupees, for totals and labels. */
export const inr = (doc: FxDoc, amount: unknown) => inrMinor(doc, amount) / 100;

/**
 * `inrMinor` inside an aggregation over the Invoice model. MongoDB rounds an exact half to even, `toFixed` rounds it up;
 * a double is an exact half-paisa only when eight times it is an odd number.
 */
export const inrMinorExpr = (amount: unknown) => ({
  $let: {
    vars: { inr: { $multiply: [
      { $ifNull: [amount, 0] },
      { $cond: [
        { $or: [{ $in: [{ $toUpper: { $ifNull: ["$currencyId", "INR"] } }, ["INR", ""]] }, { $lte: [{ $ifNull: ["$exchangeRate", 0] }, 0] }] },
        1, "$exchangeRate",
      ] },
    ] } },
    in: { $cond: [
      { $eq: [{ $mod: [{ $multiply: ["$$inr", 8] }, 2] }, 1] },
      { $floor: { $add: [{ $multiply: ["$$inr", 100] }, 0.5] } },
      { $round: [{ $multiply: [{ $round: ["$$inr", 2] }, 100] }, 0] },
    ] },
  },
});

/** Match documents whose amount, in rupees, lies in the range. */
export const inrRangeFilter = (amount: unknown, min?: number | null, max?: number | null) => ({
  $expr: { $and: [
    ...(min == null ? [] : [{ $gte: [inrMinorExpr(amount), Math.round(min * 100)] }]),
    ...(max == null ? [] : [{ $lte: [inrMinorExpr(amount), Math.round(max * 100)] }]),
  ] },
});

/** "USD 100" for a foreign document, nothing for a rupee one: shown beside its rupee value. */
export const foreignAmount = (doc: FxDoc, amount: unknown) => {
  const currency = normalizeCurrency(doc.currencyId);
  return currency === "INR" ? undefined : `${currency} ${(Number(amount) || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
};

/** What a SalesInvoice still owes, in its own currency. Convert this, not total and receipts apart: receivables hold the rupee value of the balance. */
export const invoiceDue = (inv: { totalAmount?: number; payments?: Array<{ amount?: number }> }) =>
  Number((Number(inv.totalAmount || 0) - (inv.payments ?? []).reduce((sum, p) => sum + Number(p.amount || 0), 0)).toFixed(2));

/** `invoiceDue` inside an aggregation over SalesInvoice. */
export const invoiceDueExpr = { $round: [{ $subtract: ["$totalAmount", { $sum: "$payments.amount" }] }, 2] };

/** The rate a payment is made at: the one given, else the document's own rate (no gain or loss). */
export function paymentFxRate(doc: FxDoc, given: unknown): number {
  const documentRate = documentFxRate(doc);
  const currency = normalizeCurrency(doc.currencyId);
  if (currency === "INR" || given === undefined || given === null || given === "") return documentRate;
  const rate = usableRate(currency, given);
  if (rate === null) throw new PaymentValidationError(`Enter a valid ${currency} exchange rate for this payment.`);
  return rate;
}

/** Where an exchange gain (other income) or loss (the default expense account) goes. */
export async function fxResultAccount(tenantId: string, isGain: boolean, session: ClientSession | null = null) {
  const account = isGain
    ? await Account.findOne({ tenantId, accountClass: "other_income", isPosting: { $ne: false }, isActive: { $ne: false } }).select("_id").session(session).lean<{ _id: unknown }>()
    : await findRoleAccount(tenantId, "default_expense", { session });
  if (!account) throw new PaymentValidationError(isGain ? "No other income account was found for the exchange gain." : "No default expense account was found for the exchange loss.");
  return account;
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
