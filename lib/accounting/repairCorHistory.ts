import mongoose from "mongoose";
import Invoice from "@/models/finance/Invoice";
import JournalEntry from "@/models/finance/JournalEntry";
import EInvoice from "@/models/sales/EInvoice";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { businessDate } from "@/lib/accounting/reportDate";
import { STUB_IRN } from "@/lib/einvoice/irn";
import { DOCUMENT_STATUS, EINVOICE_STATUS } from "@/lib/constants/statuses";

/**
 * Dry-run-by-default audit and safe cleanup helper for historical pre-§61.14 records:
 *   1. Posted non-INR/non-BTN bills/sales invoices stored with missing/<=0/1 exchangeRate (REPORT ONLY — never mutates GL).
 *   2. Suspected duplicate posted depreciation entries per ref+month (REPORT ONLY — never mutates GL, respects H-12 immutability).
 *   3. Pre-COR-24 stub IRN records in `EInvoice` and `SalesInvoice.einvoice` (safe metadata cleanup when `apply: true`).
 */
export interface CorHistoryReport {
  tenantId: string;
  dryRun: boolean;
  fxAtUnitRate: {
    financeInvoices: Array<{ id: string; name?: string; moveType?: string; currencyId: string; exchangeRate?: number; amountTotal?: number }>;
    salesInvoices: Array<{ id: string; number: string; currencyId: string; exchangeRate?: number; totalAmount?: number }>;
  };
  duplicateDepreciation: Array<{ ref: string; month: string; entryIds: string[] }>;
  stubEinvoices: {
    einvoiceDocs: Array<{ id: string; invoiceId: string; irn: string; ackNo?: string; ackDate?: Date }>;
    salesInvoices: Array<{ id: string; number: string; einvoice: Record<string, unknown> }>;
  };
  applied: {
    einvoiceDocsMarkedFailed: number;
    salesInvoicesMarkedFailed: number;
  };
}

const isBadForeignRate = (currencyId?: string | null, rate?: number | null) => {
  const c = String(currencyId || "INR").trim().toUpperCase();
  if (c === "INR" || c === "BTN") return false;
  const n = Number(rate);
  return !Number.isFinite(n) || n <= 0 || n === 1;
};

export async function auditAndRepairCorHistory(
  tenantId: string,
  opts: { apply?: boolean } = {},
): Promise<CorHistoryReport> {
  const apply = Boolean(opts.apply);

  // Rows a sandbox or stub filled in. Applied again as the update filter, so an IRN registered meanwhile is left alone.
  const stubSalesFilter = {
    $or: [
      { "einvoice.irn": STUB_IRN },
      { eInvoice: true, "einvoice.status": "test" },
      { eInvoice: true, "einvoice.signedQrCode": /^SANDBOX\./ },
    ],
  };
  const stubDocFilter = { status: EINVOICE_STATUS.SUCCESS, irn: STUB_IRN };

  const [finRows, salesRows, depEntries, einvRows, salesEinvRows] = await Promise.all([
    Invoice.find({
      tenantId,
      state: DOCUMENT_STATUS.POSTED,
      currencyId: { $nin: [null, "", "INR", "BTN", "inr", "btn"] },
    })
      .select("_id name moveType currencyId exchangeRate amountTotal")
      .lean<Array<{ _id: mongoose.Types.ObjectId; name?: string; moveType?: string; currencyId?: string; exchangeRate?: number; amountTotal?: number }>>(),
    SalesInvoice.find({
      tenantId,
      status: { $nin: ["draft", "cancelled", "void"] },
      currencyId: { $nin: [null, "", "INR", "BTN", "inr", "btn"] },
    })
      .select("_id number currencyId exchangeRate totalAmount")
      .lean<Array<{ _id: mongoose.Types.ObjectId; number: string; currencyId?: string; exchangeRate?: number; totalAmount?: number }>>(),
    JournalEntry.find({ tenantId, origin: "depreciation", status: DOCUMENT_STATUS.POSTED, isReversed: { $ne: true }, reversedEntryId: null })
      .select("_id header.ref header.date source.docId")
      .lean<Array<{ _id: mongoose.Types.ObjectId; header?: { ref?: string; date?: Date }; source?: { docId?: string } }>>(),
    EInvoice.find({ tenantId, ...stubDocFilter })
      .select("_id invoiceId irn ackNo ackDate")
      .lean<Array<{ _id: mongoose.Types.ObjectId; invoiceId: mongoose.Types.ObjectId; irn?: string; ackNo?: string; ackDate?: Date }>>(),
    SalesInvoice.find({ tenantId, ...stubSalesFilter })
      .select("_id number einvoice")
      .lean<Array<{ _id: mongoose.Types.ObjectId; number: string; einvoice?: Record<string, unknown> }>>(),
  ]);

  const fxFinance = finRows
    .filter((r) => isBadForeignRate(r.currencyId, r.exchangeRate))
    .map((r) => ({
      id: String(r._id),
      name: r.name,
      moveType: r.moveType,
      currencyId: String(r.currencyId || "").toUpperCase(),
      exchangeRate: r.exchangeRate,
      amountTotal: r.amountTotal,
    }));

  const fxSales = salesRows
    .filter((r) => isBadForeignRate(r.currencyId, r.exchangeRate))
    .map((r) => ({
      id: String(r._id),
      number: r.number,
      currencyId: String(r.currencyId || "").toUpperCase(),
      exchangeRate: r.exchangeRate,
      totalAmount: r.totalAmount,
    }));

  const depBuckets = new Map<string, Array<{ id: string; docId: string }>>();
  for (const je of depEntries) {
    const ref = String(je.header?.ref || "").trim();
    const dt = je.header?.date ? new Date(je.header.date) : null;
    if (!ref || !dt || Number.isNaN(dt.getTime())) continue;
    const month = businessDate(dt).slice(0, 7);
    const key = `${ref}::${month}`;
    const list = depBuckets.get(key) ?? [];
    list.push({ id: String(je._id), docId: je.source?.docId ?? "" });
    depBuckets.set(key, list);
  }
  const duplicateDepreciation = Array.from(depBuckets.entries())
    // Two assets may share a name: entries that all name different assets are not duplicates.
    .filter(([, list]) => list.length > 1 && (list.some((e) => !e.docId) || new Set(list.map((e) => e.docId)).size < list.length))
    .map(([key, list]) => {
      const at = key.lastIndexOf("::");
      return { ref: key.slice(0, at), month: key.slice(at + 2), entryIds: list.map((e) => e.id) };
    });

  // The report keeps every value `apply` removes.
  const stubDocs = einvRows.map((e) => ({ id: String(e._id), invoiceId: String(e.invoiceId), irn: String(e.irn), ackNo: e.ackNo, ackDate: e.ackDate }));
  const stubSales = salesEinvRows.map((s) => ({
    id: String(s._id),
    number: s.number,
    einvoice: s.einvoice ?? {},
  }));

  let einvoiceDocsMarkedFailed = 0;
  let salesInvoicesMarkedFailed = 0;
  if (apply) {
    if (stubDocs.length) {
      const res = await EInvoice.updateMany(
        { tenantId, _id: { $in: einvRows.map((d) => d._id) }, ...stubDocFilter },
        {
          $unset: { irn: 1, ackNo: 1, ackDate: 1 },
          $set: {
            status: EINVOICE_STATUS.FAILED,
            errorMessage: "Pre-COR-24 stub IRN cleared; regenerate through a connected GSP.",
          },
        },
      );
      einvoiceDocsMarkedFailed = res.modifiedCount ?? 0;
    }
    if (stubSales.length) {
      const res = await SalesInvoice.updateMany(
        { tenantId, _id: { $in: salesEinvRows.map((s) => s._id) }, ...stubSalesFilter },
        {
          // The e-way bill came from the same stub; left behind it would read as a registered one.
          $unset: Object.fromEntries(["irn", "ackNo", "ackDate", "signedQrCode", "cancelDate", "ewbNo", "ewbDate", "validUpto"].map((k) => [`einvoice.${k}`, 1])),
          $set: {
            eInvoice: false,
            eWaybill: false,
            "einvoice.status": "failed",
            "einvoice.lastError": "Pre-COR-24 stub/sandbox IRN cleared; regenerate through a connected GSP.",
          },
        },
      );
      salesInvoicesMarkedFailed = res.modifiedCount ?? 0;
    }
  }

  return {
    tenantId,
    dryRun: !apply,
    fxAtUnitRate: { financeInvoices: fxFinance, salesInvoices: fxSales },
    duplicateDepreciation,
    stubEinvoices: { einvoiceDocs: stubDocs, salesInvoices: stubSales },
    applied: { einvoiceDocsMarkedFailed, salesInvoicesMarkedFailed },
  };
}

