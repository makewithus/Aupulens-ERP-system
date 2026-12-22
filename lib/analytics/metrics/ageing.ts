/**
 * CH-07 (PRD §63.6): receivables and payables ageing from the subledger open items. Server only.
 *
 * AR = open SalesInvoices (the canonical customer-invoice store; residual = totalAmount − payments, the
 * amount `postSalesInvoiceJournal` debits to AR less receipts) plus posted legacy finance `out_invoice`
 * residuals. Credit notes of both kinds are negative. AP = posted vendor bills' `amountResidual` (refunds negative).
 * Drafts never count: a SalesInvoice posts once it leaves draft, an Invoice only in state `posted`.
 * Buckets are by days past the due date in IST business days.
 */
import { inrMinorExpr } from "@/lib/accounting/fxRate";
import Invoice from "@/models/finance/Invoice";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { BUSINESS_TIMEZONE, businessDate, businessDayRange } from "@/lib/accounting/reportDate";
import { DOCUMENT_STATUS, SALES_INVOICE_STATUS } from "@/lib/constants/statuses";
import { AGEING_BUCKETS, ageingBucketOf, ageingDueWindow, daysPastDue, type AgeingBucketId } from "./contract";

export type AgeingSide = "ar" | "ap";

const dayOf = (date: unknown) => ({ $dateToString: { format: "%Y-%m-%d", date, timezone: BUSINESS_TIMEZONE } });
const paise = (v: unknown) => ({ $round: [{ $multiply: [{ $ifNull: [v, 0] }, 100] }, 0] });

const MOVES: Record<AgeingSide, string[]> = { ar: ["out_invoice", "out_refund"], ap: ["in_invoice", "in_refund"] };
/** SalesInvoices with money still owed on them (posted, not cancelled, not paid). */
export const OPEN_SALES_INVOICE = {
  status: { $in: [SALES_INVOICE_STATUS.SAVED, SALES_INVOICE_STATUS.PARTIALLY_PAID, SALES_INVOICE_STATUS.OVERDUE] },
  markedFullyPaid: { $ne: true },
};

export const todayIst = () => businessDate(new Date()) as string;

/** Mongo `dueDate` filter for one bucket on `today` (IST day edges); null for an unknown bucket id. */
export function ageingDueFilter(bucketId: string, today = todayIst()) {
  const w = ageingDueWindow(bucketId, today);
  return w ? { dueDate: businessDayRange(w.from, w.to) } : null;
}

/** Open items in minor units per bucket as at `today`. Two indexed reads, no journal scan. */
export async function ageOpenItems(tenantId: string, side: AgeingSide, today = todayIst()) {
  type Row = { _id: string | null; net: number };
  const [legacy, sales] = await Promise.all([
    Invoice.aggregate<Row>([
      { $match: { tenantId, state: DOCUMENT_STATUS.POSTED, moveType: { $in: MOVES[side] }, amountResidual: { $ne: 0 }, isHistoryOnly: { $ne: true } } },
      {
        $group: {
          _id: dayOf("$dueDate"),
          net: { $sum: { $multiply: [inrMinorExpr("$amountResidual"), { $cond: [{ $in: ["$moveType", ["out_refund", "in_refund"]] }, -1, 1] }] } },
        },
      },
    ]),
    side === "ar"
      ? SalesInvoice.aggregate<Row>([
          { $match: { tenantId, ...OPEN_SALES_INVOICE, isHistoryOnly: { $ne: true } } },
          { $project: { d: dayOf("$dueDate"), cn: { $eq: ["$isCreditNote", true] }, r: { $subtract: [paise("$totalAmount"), paise({ $sum: "$payments.amount" })] } } },
          { $match: { r: { $gt: 0 } } },
          { $group: { _id: "$d", net: { $sum: { $multiply: ["$r", { $cond: ["$cn", -1, 1] }] } } } },
        ])
      : Promise.resolve([] as Row[]),
  ]);
  const buckets = Object.fromEntries(AGEING_BUCKETS.map((b) => [b.id, 0])) as Record<AgeingBucketId, number>;
  let totalMinor = 0;
  for (const r of [...legacy, ...sales]) {
    buckets[ageingBucketOf(daysPastDue(r._id ?? today, today)).id] += r.net;
    totalMinor += r.net;
  }
  return { today, buckets, totalMinor };
}
