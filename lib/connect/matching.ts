/**
 * §64.7 matching for a captured payment (INT-08, D22): deterministic keys in order, stopping at the first single hit.
 *  1. reference we issued: `fields.invoiceRef` (notes.invoice_id, INT-07) names a SalesInvoice of this workspace;
 *  2. external id: `external_ids` maps the provider order or invoice to a SalesInvoice;
 *  3. party plus open amount: payer email, phone or GSTIN resolves to exactly one customer, then one open invoice of
 *     exactly the amount, or else the only exact combination of up to 3 of its open invoices (in paise).
 * Key 4 (agent proposal) is not built: no model is ever called here. A known payer without a single hit, or a payer
 * matching several customers, comes back with `exception` so the caller raises a Work Item. Server only.
 */
import mongoose from "mongoose";
import ExternalId from "@/models/shared/ExternalId";
import Customer from "@/models/sales/Customer";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { OPEN_SALES_INVOICE } from "@/lib/analytics/metrics/ageing";
import { normalizeCurrency } from "@/lib/accounting/fxRate";
import type { CanonicalEvent } from "./canonical";

export type MatchedInvoice = { _id: mongoose.Types.ObjectId; customerId: mongoose.Types.ObjectId; number: string };
export type Allocation = { invoice: MatchedInvoice; amountMinor: number };
export type PaymentMatch = { key: 1 | 2 | 3 | null; allocations: Allocation[]; payerId: mongoose.Types.ObjectId | null; exception: string | null };

type OpenInvoice = MatchedInvoice & { totalAmount: number; payments?: { amount: number }[]; status: string; markedFullyPaid?: boolean; currencyId?: string };
const INVOICE_FIELDS = "customerId number totalAmount payments status markedFullyPaid dueDate currencyId";
/** shortcut: key 3 looks at a payer's 60 oldest open invoices (C(60,3) = 34,220 sums); raise with a smarter search if payers carry more. */
export const KEY3_MAX_INVOICES = 60;

const paise = (major: number) => Math.round(Number(major || 0) * 100);
export const dueMinor = (inv: Pick<OpenInvoice, "totalAmount" | "payments">) => paise(inv.totalAmount) - (inv.payments ?? []).reduce((s, p) => s + paise(p.amount), 0);
/** COR-18: receipts here are in rupees, so they never settle a foreign invoice; a person applies those. */
const isRupee = (inv: OpenInvoice) => normalizeCurrency(inv.currencyId) === "INR";
const isOpen = (inv: OpenInvoice) => isRupee(inv) && (OPEN_SALES_INVOICE.status.$in as readonly string[]).includes(inv.status) && !inv.markedFullyPaid && dueMinor(inv) > 0;
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The only subset (size 1, else 2..maxSize) of `dues` summing exactly to `amount`; "none" or "many" otherwise. Pure. */
export function exactSubset<T extends { dueMinor: number }>(dues: T[], amount: number, maxSize = 3): T[] | "none" | "many" {
  const singles = dues.filter((d) => d.dueMinor === amount);
  if (singles.length) return singles.length === 1 ? singles : "many";
  let hit: T[] | null = null;
  const pick: T[] = [];
  const walk = (start: number, rest: number): boolean => {
    if (pick.length >= 2 && rest === 0) {
      if (hit) return true; // a second combination: ambiguous, stop
      hit = [...pick];
      return false;
    }
    if (pick.length === maxSize) return false;
    for (let i = start; i < dues.length; i++) {
      if (dues[i].dueMinor > rest) continue;
      pick.push(dues[i]);
      const stop = walk(i + 1, rest - dues[i].dueMinor);
      pick.pop();
      if (stop) return true;
    }
    return false;
  };
  if (walk(0, amount)) return "many";
  return hit ?? "none";
}

/** One invoice from key 1 or 2: allocate up to its open amount; a non-open invoice still names the payer. */
function single(key: 1 | 2, inv: OpenInvoice, amount: number): PaymentMatch {
  const allocations = isOpen(inv) ? [{ invoice: inv, amountMinor: Math.min(amount, dueMinor(inv)) }] : [];
  const exception = allocations.length ? null : `Invoice ${inv.number} named by the payment is ${isRupee(inv) ? "not open" : `in ${inv.currencyId}`}; the receipt went to customer advances.`;
  return { key, allocations, payerId: inv.customerId, exception };
}

async function payerCustomers(tenantId: string, f: CanonicalEvent["fields"], session: mongoose.ClientSession | null) {
  const or: Record<string, unknown>[] = [];
  const email = typeof f.payerEmail === "string" ? f.payerEmail.trim() : "";
  if (email) {
    const re = new RegExp(`^${escapeRegex(email)}$`, "i");
    or.push({ "contact_details.email": re }, { "contactPersons.email": re });
  }
  // shortcut: phone matches when a stored number ends with the payer's last 10 digits and nothing but formatting follows.
  const digits = typeof f.payerPhone === "string" ? f.payerPhone.replace(/\D/g, "").slice(-10) : "";
  if (digits.length === 10) {
    const re = new RegExp(`${digits.split("").join("\\D*")}\\D*$`);
    or.push({ "contact_details.phone": re }, { "contact_details.mobile": re }, { "contactPersons.mobile": re });
  }
  const gstin = typeof f.payerGstin === "string" ? f.payerGstin.trim().toUpperCase() : "";
  if (gstin) or.push({ gstin });
  if (!or.length) return null;
  return Customer.find({ tenantId, $or: or }, "_id").limit(2).session(session).lean<Array<{ _id: mongoose.Types.ObjectId }>>();
}

export async function matchPayment(c: Pick<CanonicalEvent, "amountMinor" | "fields">, conn: { _id: unknown; tenantId: string }, session: mongoose.ClientSession | null): Promise<PaymentMatch> {
  const tenantId = conn.tenantId;
  const amount = c.amountMinor ?? 0;
  const none: PaymentMatch = { key: null, allocations: [], payerId: null, exception: null };
  const load = (id: unknown) => SalesInvoice.findOne({ _id: id, tenantId }, INVOICE_FIELDS).session(session).lean<OpenInvoice>();

  const ref = c.fields.invoiceRef;
  const byRef = typeof ref === "string" && mongoose.isValidObjectId(ref) ? await load(ref) : null;
  if (byRef) return single(1, byRef, amount);

  for (const [objectType, id] of [["order", c.fields.orderId], ["invoice", c.fields.invoiceId]] as const) {
    if (typeof id !== "string" || !id) continue;
    const link = await ExternalId.findOne({ tenantId, connectionId: conn._id, objectType, externalId: id, model: "SalesInvoice", recordId: { $ne: null } }, "recordId").session(session).lean<{ recordId: unknown }>();
    const inv = link ? await load(link.recordId) : null;
    if (inv) return single(2, inv, amount);
  }

  const payers = await payerCustomers(tenantId, c.fields, session);
  if (!payers?.length) return none;
  if (payers.length > 1) return { ...none, exception: "The payer's email, phone or GSTIN matches more than one customer; the receipt went to customer advances." };
  const payerId = payers[0]._id;
  const open = await SalesInvoice.find({ tenantId, customerId: payerId, ...OPEN_SALES_INVOICE, isCreditNote: { $ne: true }, currencyId: { $in: [null, "", "INR"] } }, INVOICE_FIELDS).sort({ dueDate: 1, _id: 1 }).limit(KEY3_MAX_INVOICES).session(session).lean<OpenInvoice[]>();
  const dues = open.map((inv) => ({ inv, dueMinor: dueMinor(inv) })).filter((d) => d.dueMinor > 0);
  const hit = exactSubset(dues, amount);
  if (Array.isArray(hit)) return { key: 3, allocations: hit.map((d) => ({ invoice: d.inv, amountMinor: d.dueMinor })), payerId, exception: null };
  const why = hit === "many" ? "more than one set of its open invoices adds up to" : "no open invoice or combination of up to 3 adds up to";
  return { key: null, allocations: [], payerId, exception: `Known payer, but ${why} the amount received; the receipt went to customer advances. Apply it by hand.` };
}
