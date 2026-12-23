import mongoose from "mongoose";
import Vendor from "@/models/admin/Vendor";
import Invoice from "@/models/finance/Invoice";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import SupplierScore from "@/models/purchase/SupplierScore";
import Party from "@/models/shared/Party";
import { DOCUMENT_STATUS, PAYMENT_STATE } from "@/lib/constants/statuses";
import { inrMinor } from "@/lib/accounting/fxRate";

/**
 * PRC-06 / PRC-14 (Cross-module 05 pp. 2-4, 9, GT-PRC-4):
 * Supplier 360 scorecard (spend, OTIF, quality rejects, open POs, MSME status) and
 * MSMED Act s.15 / IT s.43B(h) 45-day due-date calculator.
 */

export interface MsmeDueRow {
  billId: string;
  billNumber: string;
  supplierId: string;
  supplierName: string;
  msmeCategory: "micro" | "small" | "medium";
  udyam?: string;
  invoiceDate: string;
  agreedDueDate: string;
  statutoryDueDate: string;
  amountResidualMinor: number;
  daysUntilStatutoryDue: number;
  daysOverdue: number;
  overdue: boolean;
  disallowed43Bh: boolean;
}

export function computeStatutoryMsmeDueDate(invoiceDate: Date, agreedDueDate?: Date | null): Date {
  const baseMs = invoiceDate.getTime();
  // MSMED Act s.15: written agreement capped at 45 days; otherwise 15 days default.
  const cap45 = new Date(baseMs + 45 * 86400_000);
  if (!agreedDueDate || Number.isNaN(agreedDueDate.getTime()) || agreedDueDate <= invoiceDate) {
    return new Date(baseMs + 15 * 86400_000);
  }
  return agreedDueDate <= cap45 ? agreedDueDate : cap45;
}

export async function getMsmeDuesReport(
  tenantId: string,
  opts: { asOf?: Date; withinDays?: number } = {},
): Promise<{ asOf: string; count: number; totalOverdueMinor: number; total43BhDisallowedMinor: number; rows: MsmeDueRow[] }> {
  const asOf = opts.asOf ?? new Date();
  const [msmeParties, openBills] = await Promise.all([
    Party.find({ tenantId, "msme.category": { $in: ["micro", "small", "medium"] } })
      .select("_id legalName displayName msme")
      .lean<any[]>(),
    Invoice.find({
      tenantId,
      moveType: "in_invoice",
      state: DOCUMENT_STATUS.POSTED,
      paymentState: { $ne: PAYMENT_STATE.PAID },
    })
      .sort({ invoiceDate: 1 })
      .lean<any[]>(),
  ]);

  const partyById = new Map(msmeParties.map((p) => [String(p._id), p]));
  const rows: MsmeDueRow[] = [];

  for (const bill of openBills) {
    const supplierId = String(bill.vendorId ?? bill.partnerId ?? "");
    const party = partyById.get(supplierId);
    if (!party?.msme?.category) continue;

    const invDate = new Date(bill.invoiceDate || bill.createdAt || asOf);
    const agreedDue = bill.dueDate ? new Date(bill.dueDate) : null;
    const statutoryDue = computeStatutoryMsmeDueDate(invDate, agreedDue);

    const diffMs = statutoryDue.getTime() - asOf.getTime();
    const daysUntilDue = Math.floor(diffMs / 86400_000);
    const daysOverdue = Math.max(0, Math.floor((asOf.getTime() - statutoryDue.getTime()) / 86400_000));
    const overdue = asOf > statutoryDue;

    if (opts.withinDays !== undefined && daysUntilDue > opts.withinDays) continue;

    const residualMinor = inrMinor(bill, bill.amountResidual ?? bill.amountTotal);
    const cat = party.msme.category as "micro" | "small" | "medium";

    rows.push({
      billId: String(bill._id),
      billNumber: String(bill.name || bill._id),
      supplierId,
      supplierName: party.displayName || party.legalName || "Supplier",
      msmeCategory: cat,
      udyam: party.msme.udyam,
      invoiceDate: invDate.toISOString(),
      agreedDueDate: (agreedDue ?? statutoryDue).toISOString(),
      statutoryDueDate: statutoryDue.toISOString(),
      amountResidualMinor: residualMinor,
      daysUntilStatutoryDue: daysUntilDue,
      daysOverdue,
      overdue,
      // IT Act s.43B(h) applies specifically to Micro & Small enterprises unpaid past s.15 due date
      disallowed43Bh: overdue && (cat === "micro" || cat === "small") && residualMinor > 0,
    });
  }

  return {
    asOf: asOf.toISOString(),
    count: rows.length,
    totalOverdueMinor: rows.filter((r) => r.overdue).reduce((s, r) => s + r.amountResidualMinor, 0),
    total43BhDisallowedMinor: rows.filter((r) => r.disallowed43Bh).reduce((s, r) => s + r.amountResidualMinor, 0),
    rows,
  };
}

export async function getSupplierScorecard(tenantId: string, partyId: string) {
  if (!mongoose.isValidObjectId(partyId)) {
    throw new Error("Invalid supplier partyId.");
  }
  const oid = new mongoose.Types.ObjectId(partyId);
  const [party, vendor, score, pos, msmeReport] = await Promise.all([
    Party.findOne({ _id: oid, tenantId }).lean<any>(),
    Vendor.findOne({ _id: oid, tenantId }).lean<any>(),
    SupplierScore.findOne({ tenantId, partyId: oid, period: "overall" }).lean<any>(),
    PurchaseOrder.find({ tenantId, $or: [{ partnerId: oid }, { partyId: oid }], status: { $ne: DOCUMENT_STATUS.CANCELLED } })
      .sort({ dateOrder: -1 })
      .limit(25)
      .lean<any[]>(),
    getMsmeDuesReport(tenantId),
  ]);

  const supplierMsmeBills = msmeReport.rows.filter((r) => r.supplierId === partyId);
  const totalSpendMinor = pos.reduce(
    (s, p) => s + Number(p.totals?.totalMinor ?? Math.round(Number(p.totals?.amountTotal || 0) * 100)),
    0,
  );
  const openPos = pos.filter((p) => ![DOCUMENT_STATUS.CLOSED, DOCUMENT_STATUS.CANCELLED, "billed"].includes(String(p.status)));

  return {
    partyId,
    name: party?.displayName || party?.legalName || vendor?.name || "Supplier",
    gstin: party?.gstins?.[0]?.gstin ?? null,
    msme: party?.msme ?? null,
    scorecard: {
      otifPct: score?.otifPct ?? 100,
      rejectPct: score?.rejectPct ?? 0,
      priceIndex: score?.priceIndex ?? 1,
      avgLeadTimeDays: score?.avgLeadTimeDays ?? 7,
      totalPos: Math.max(score?.totalPos ?? 0, pos.length),
      openPoCount: openPos.length,
      totalSpendMinor,
    },
    openPos: openPos.map((p) => ({
      _id: String(p._id),
      name: p.name,
      status: p.status,
      dateOrder: p.dateOrder,
      amountTotal: p.totals?.amountTotal ?? 0,
    })),
    msmeDues: supplierMsmeBills,
  };
}

