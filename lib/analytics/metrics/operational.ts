/**
 * CH-08 / CH-09 (PRD §63.6): metrics that are not a statement row. Server only.
 *
 * Each loader returns rows keyed by IST business day (`d`), optionally by member (`k`): a numerator `n`
 * (minor units for INR metrics) and, for rates, a denominator `den`. `service.ts` turns them into buckets:
 * period sums, a rate over the bucket, or a closing balance (all rows up to the bucket end).
 */
import mongoose from "mongoose";
import JournalEntry from "@/models/finance/JournalEntry";
import JournalLine from "@/models/finance/JournalLine";
import SaleOrder from "@/models/sales/SaleOrder";
import SalesQuotation from "@/models/sales/SalesQuotation";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { BUSINESS_TIMEZONE, businessDayRange } from "@/lib/accounting/reportDate";
import { DOCUMENT_STATUS, QUOTE_STATUS, SALES_INVOICE_STATUS, SALES_ORDER_STATUS } from "@/lib/constants/statuses";
import type { Placement } from "@/lib/accounting/statements/placement";
import type { DayRange } from "@/lib/accounting/statements/periods";
import type { MetricId } from "./registry";

export type DayRow = { d: string; k?: string; n: number; den?: number };
export type OpCtx = { tenantId: string; to: string; ledgerStoreActive: boolean; placementMap: Map<string, Placement> };
export type Reconcile = { report: string; line: string; valueMinor: number };
type OpMetric = {
  load: (ctx: OpCtx) => Promise<DayRow[]>;
  /** Independent figure for the whole requested range, compared with the metric's total (stamp.reconciles). */
  reconcile?: (ctx: OpCtx, range: DayRange) => Promise<Reconcile>;
};

const dayOf = (date: unknown) => ({ $dateToString: { format: "%Y-%m-%d", date, timezone: BUSINESS_TIMEZONE } });
const paise = (v: unknown) => ({ $round: [{ $multiply: [{ $ifNull: [v, 0] }, 100] }, 0] });
const endOf = (day: string) => (businessDayRange(day, day) as Record<string, Date>).$lte;
const groupByDay = { $group: { _id: "$d", n: { $sum: "$n" }, den: { $sum: "$den" } } };
const rows = (r: Array<{ _id: string; n: number; den?: number }>): DayRow[] => r.map((x) => ({ d: x._id, n: x.n, den: x.den }));

/**
 * A confirmed (booked) order: the Sales Orders flow's confirmed / on hold / closed, or a legacy order
 * (no `salesOrderStatus`) confirmed through its document status. Drafts, approvals pending and voids are not bookings.
 */
export const BOOKED_ORDER = {
  $or: [
    { salesOrderStatus: { $in: [SALES_ORDER_STATUS.CONFIRMED, SALES_ORDER_STATUS.ON_HOLD, SALES_ORDER_STATUS.CLOSED] } },
    { salesOrderStatus: null, status: { $in: [DOCUMENT_STATUS.APPROVED, DOCUMENT_STATUS.POSTED, DOCUMENT_STATUS.CLOSED, "sale", "done"] } },
  ],
};
/** Issued sales invoices (posted to the GL once they leave draft; cancelled ones are reversed). */
const ISSUED_INVOICE = { status: { $nin: [SALES_INVOICE_STATUS.DRAFT, SALES_INVOICE_STATUS.CANCELLED] } };

const revenueAccountIds = (ctx: OpCtx) =>
  [...ctx.placementMap.values()].filter((p) => p.classId === "revenue").map((p) => new mongoose.Types.ObjectId(p.accountId));

export const OPERATIONAL: Partial<Record<MetricId, OpMetric>> = {
  // Confirmed orders ex-GST by order date (IST).
  "sales.bookings": {
    load: async ({ tenantId, to }) =>
      rows(await SaleOrder.aggregate([
        { $match: { tenantId, ...BOOKED_ORDER, "header.dateOrder": { $lte: endOf(to) } } },
        { $project: { d: dayOf("$header.dateOrder"), n: paise("$totals.amountUntaxed") } },
        groupByDay,
      ])),
  },

  // Posted sales-invoice revenue lines (origin "sales" on revenue-from-operations accounts), credit positive,
  // by journal date = invoice date (IST); journal_lines for D13 cut-over tenants, posted journals otherwise.
  "sales.invoiced": {
    load: async (ctx) => {
      const ids = revenueAccountIds(ctx);
      const end = endOf(ctx.to);
      if (ctx.ledgerStoreActive) {
        return rows(await JournalLine.aggregate([
          { $match: { tenantId: ctx.tenantId, origin: "sales", accountId: { $in: ids }, accountingDate: { $lte: end } } },
          { $project: { d: dayOf("$accountingDate"), n: { $multiply: ["$netMinor", -1] } } },
          groupByDay,
        ]));
      }
      return rows(await JournalEntry.aggregate([
        { $match: { tenantId: ctx.tenantId, status: DOCUMENT_STATUS.POSTED, origin: "sales", "header.date": { $lte: end } } },
        { $unwind: "$lineIds" },
        { $match: { "lineIds.accountId": { $in: ids } } },
        { $project: { d: dayOf("$header.date"), n: { $subtract: [paise("$lineIds.credit"), paise("$lineIds.debit")] } } },
        groupByDay,
      ]));
    },
    // The sales subledger: issued invoices' ex-GST amount (what postSalesInvoiceJournal credits to revenue).
    reconcile: async ({ tenantId }, r) => {
      const [x] = await SalesInvoice.aggregate([
        { $match: { tenantId, ...ISSUED_INVOICE, invoiceDate: businessDayRange(r.from, r.to) } },
        { $group: { _id: null, n: { $sum: paise("$taxableAmount") } } },
      ]);
      return { report: "sales_invoices", line: "taxableAmount", valueMinor: x?.n ?? 0 };
    },
  },

  // Of the quotes issued (not draft) in a period, by quote date, the share that became an order or invoice.
  "sales.quote_conversion": {
    load: async ({ tenantId, to }) =>
      rows(await SalesQuotation.aggregate([
        { $match: { tenantId, status: { $ne: QUOTE_STATUS.DRAFT }, quoteDate: { $lte: endOf(to) } } },
        {
          $project: {
            d: dayOf("$quoteDate"),
            den: { $literal: 1 },
            n: { $cond: [{ $or: [{ $gt: ["$saleOrderId", null] }, { $gt: ["$convertedInvoiceId", null] }, { $eq: ["$status", QUOTE_STATUS.INVOICED] }] }, 1, 0] },
          },
        },
        groupByDay,
      ])),
  },
};
