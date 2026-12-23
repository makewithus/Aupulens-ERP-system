import mongoose, { type ClientSession } from "mongoose";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import PurchaseOrder, { type IPurchaseOrder } from "@/models/finance/PurchaseOrder";
import PurchaseRequisition from "@/models/purchase/PurchaseRequisition";
import PurchaseRfq from "@/models/purchase/PurchaseRfq";
import SupplierScore from "@/models/purchase/SupplierScore";
import PartyRole from "@/models/shared/PartyRole";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { fiscalYearLabel } from "@/lib/accounting/ledgerStore";
import { getNextSequenceAtLeast } from "@/lib/sales/invoiceNumbering";
import { KernelError, type KernelActor, type TransitionContext } from "@/lib/kernel/types";
import { createDocument } from "@/lib/kernel";
import { isKernelModuleEnabled } from "@/lib/platform/featureFlags";

/**
 * PRC-01 & PRC-02 (Cross-module 05 pp. 2-4, 7):
 * Requisition, RFQ, Purchase Order lifecycle & commitment tracking, plus event-driven
 * PO `receivedQty`, `status`, and SupplierScore OTIF updates from validated receipts.
 */

export async function assertVendorPartyAllowed(
  tenantId: string,
  partyId: unknown,
  session?: ClientSession | null,
): Promise<void> {
  if (!partyId || !mongoose.isValidObjectId(String(partyId))) return;
  const oid = new mongoose.Types.ObjectId(String(partyId));
  const [vendor, partyVendor, customer] = await Promise.all([
    mongoose.models?.Vendor ? Vendor.findOne({ _id: oid, tenantId }).select("_id").session(session ?? null).lean() : null,
    mongoose.models?.PartyRole
      ? PartyRole.findOne({ partyId: oid, tenantId, role: "vendor", status: { $ne: "blocked" } })
          .select("_id")
          .session(session ?? null)
          .lean()
      : null,
    mongoose.models?.Customer ? Customer.findOne({ _id: oid, tenantId }).select("_id").session(session ?? null).lean() : null,
  ]);
  if (customer && !vendor && !partyVendor) {
    throw new KernelError("VALIDATION_ERROR", "Supplier on procurement documents cannot be a Sales-only customer.", {
      code: "INVALID_VENDOR_PARTY",
      partyId: String(partyId),
    });
  }
}

export function normalizePurchaseOrderLinesAndTotals(lines: any[]) {
  let taxableMinor = 0;
  let taxMinor = 0;

  const normalized = lines.map((raw: any) => {
    const prodOid = raw.productId ?? raw.itemId;
    const productQty = Number(raw.productQty ?? raw.qtyOrdered ?? 1);
    const unitPriceMinor =
      raw.unitPriceMinor !== undefined && raw.unitPriceMinor !== null
        ? Math.round(Number(raw.unitPriceMinor))
        : Math.round(Number(raw.priceUnit ?? 0) * 100);
    const priceUnit = Number((unitPriceMinor / 100).toFixed(4));
    const discountPct = Number(raw.discountPct ?? 0);

    const lineGrossMinor = Math.round(productQty * unitPriceMinor * (1 - discountPct / 100));
    const subMinor =
      raw.priceSubtotal !== undefined && raw.priceSubtotal !== null && raw.unitPriceMinor === undefined && !discountPct
        ? Math.round(Number(raw.priceSubtotal) * 100)
        : lineGrossMinor;

    const taxPctFromIds = Array.isArray(raw.taxIds)
      ? raw.taxIds.reduce((s: number, t: any) => s + (Number(t?.amount ?? t) || 0), 0)
      : 0;
    const gstRate = Number(raw.gstRate ?? taxPctFromIds ?? 0);
    const lineTaxMinor = Math.round((subMinor * gstRate) / 100);

    taxableMinor += subMinor;
    taxMinor += lineTaxMinor;

    return {
      ...raw,
      ...(prodOid ? { productId: prodOid, itemId: raw.itemId ?? prodOid } : {}),
      name: String(raw.name || raw.description || "Purchase item"),
      uom: String(raw.uom || "PCS"),
      productQty,
      priceUnit,
      unitPriceMinor,
      discountPct,
      gstRate,
      priceSubtotal: Number((subMinor / 100).toFixed(2)),
      receivedQty: Number(raw.receivedQty ?? 0),
      billedQty: Number(raw.billedQty ?? 0),
      tolerance: {
        qtyPct: Number(raw.tolerance?.qtyPct ?? 0),
        pricePct: Number(raw.tolerance?.pricePct ?? 2),
      },
    };
  });

  const totalMinor = taxableMinor + taxMinor;
  return {
    normalized,
    totals: {
      amountUntaxed: Number((taxableMinor / 100).toFixed(2)),
      amountTax: Number((taxMinor / 100).toFixed(2)),
      amountTotal: Number((totalMinor / 100).toFixed(2)),
      taxableMinor,
      taxMinor,
      totalMinor,
    },
  };
}

export async function beforeCreateRequisition(
  input: Record<string, unknown>,
  ctx: { tenantId: string; actor: KernelActor; session: ClientSession | null },
) {
  const lines = Array.isArray(input.lines) ? input.lines : [];
  if (lines.length === 0) {
    throw new KernelError("VALIDATION_ERROR", "Requisition needs at least one line.");
  }
  const number = input.number ? String(input.number).trim() : undefined;
  let finalNumber = number;
  if (!finalNumber) {
    const fy = fiscalYearLabel(new Date());
    const seq = await getNextSequenceAtLeast(ctx.tenantId, `purchase_req:${fy}`, 1, ctx.session ?? undefined);
    finalNumber = `PR/${fy}/${String(seq).padStart(5, "0")}`;
  }
  return {
    ...input,
    number: finalNumber,
    requestedBy: input.requestedBy ?? { kind: ctx.actor.kind, id: ctx.actor.id, ...(ctx.actor.name ? { name: ctx.actor.name } : {}) },
  };
}

export async function beforeCreateRfq(
  input: Record<string, unknown>,
  ctx: { tenantId: string; actor: KernelActor; session: ClientSession | null },
) {
  const lines = Array.isArray(input.lines) ? input.lines : [];
  if (lines.length === 0) {
    throw new KernelError("VALIDATION_ERROR", "RFQ needs at least one line.");
  }
  let finalNumber = input.number ? String(input.number).trim() : "";
  if (!finalNumber) {
    const fy = fiscalYearLabel(new Date());
    const seq = await getNextSequenceAtLeast(ctx.tenantId, `purchase_rfq:${fy}`, 1, ctx.session ?? undefined);
    finalNumber = `RFQ/${fy}/${String(seq).padStart(5, "0")}`;
  }
  return { ...input, number: finalNumber };
}

export async function beforeCreatePurchaseOrder(
  input: Record<string, unknown>,
  ctx: { tenantId: string; actor: KernelActor; session: ClientSession | null },
) {
  const partnerId = input.partyId ?? input.partnerId;
  if (!partnerId) {
    throw new KernelError("VALIDATION_ERROR", "Purchase order requires partnerId / partyId.");
  }
  if (await isKernelModuleEnabled(ctx.tenantId, "procurement")) {
    await assertVendorPartyAllowed(ctx.tenantId, partnerId, ctx.session);
  }

  const rawLines = Array.isArray(input.orderLines ?? input.lines) ? ((input.orderLines ?? input.lines) as any[]) : [];
  const { normalized, totals } = normalizePurchaseOrderLinesAndTotals(rawLines);
  const dateOrder = input.dateOrder ? new Date(String(input.dateOrder)) : new Date();
  let name = input.name ? String(input.name).trim() : "";
  if (!name) {
    const fy = fiscalYearLabel(dateOrder);
    const seq = await getNextSequenceAtLeast(ctx.tenantId, `purchase_order:${fy}`, 1, ctx.session ?? undefined);
    name = `PO/${fy}/${String(seq).padStart(5, "0")}`;
  }

  return {
    ...input,
    name,
    partnerId,
    partyId: partnerId,
    dateOrder,
    orderLines: normalized,
    totals: input.totals ?? totals,
  };
}

export async function awardRfqToSupplier(ctx: TransitionContext) {
  const { tenantId, doc, payload, actor, session } = ctx;
  const partyId = String(payload?.partyId || doc.awardedPartyId || "");
  if (!partyId || !mongoose.isValidObjectId(partyId)) {
    throw new KernelError("VALIDATION_ERROR", "Awarding an RFQ requires payload.partyId.");
  }
  await assertVendorPartyAllowed(tenantId, partyId, session);

  const reply = (doc.replies ?? []).find((r: any) => String(r.partyId) === partyId);
  if (!reply) {
    throw new KernelError("VALIDATION_ERROR", "Awarded supplier has no recorded reply on this RFQ.");
  }

  const orderLines = (doc.lines ?? []).map((l: any) => {
    const repLine = (reply.lines ?? []).find((rl: any) => String(rl.lineRef) === String(l._id));
    const unitPriceMinor = Number(repLine?.unitPriceMinor ?? l.targetUnitPriceMinor ?? 0);
    return {
      productId: l.itemId ?? new mongoose.Types.ObjectId(),
      itemId: l.itemId,
      name: l.description,
      uom: l.uom || "PCS",
      productQty: l.qty,
      unitPriceMinor,
      priceUnit: unitPriceMinor / 100,
      gstRate: Number(payload?.gstRate ?? 18),
      requisitionLineId: l.requisitionLineId,
    };
  });

  const { doc: poDoc } = await createDocument({
    tenantId,
    docType: "purchase.order",
    actor,
    data: {
      partnerId: partyId,
      partyId,
      rfqId: doc._id,
      requisitionId: doc.requisitionIds?.[0],
      source: "rfq",
      placeOfSupply: payload?.placeOfSupply,
      shipToWarehouseId: payload?.shipToWarehouseId,
      orderLines,
      createdBy: mongoose.isValidObjectId(actor.id) ? actor.id : undefined,
    },
    idempotencyKey: `rfq-award:${String(doc._id)}`,
    session,
  });

  if (Array.isArray(doc.requisitionIds) && doc.requisitionIds.length > 0) {
    await PurchaseRequisition.updateMany(
      { _id: { $in: doc.requisitionIds }, tenantId, state: "approved" },
      { $set: { state: "ordered" }, $addToSet: { orderedPoIds: (poDoc as any)._id } },
      { session: session ?? undefined },
    );
  }

  return {
    awardedPartyId: new mongoose.Types.ObjectId(partyId),
    ...(payload?.reason ? { awardReason: String(payload.reason) } : {}),
    poId: (poDoc as any)._id,
  };
}

/**
 * A receipt typed on the screen names its order only by number. Links it to the order (so received quantities are
 * tracked) and fills each line's missing cost from the order's net price in INR. Null when no such order exists.
 */
export async function linkReceiptToPo<L extends { itemId: unknown; unitCostMinor?: unknown }>(tenantId: string, poName: string, lines: L[]) {
  const po = await PurchaseOrder.findOne({ tenantId, name: poName }).lean<any>();
  if (!po) return null;
  // No rate on a foreign order: leave the cost to the item's own rather than booking dollars as rupees.
  const fxRate = (po.currency || "INR") === "INR" ? 1 : Number(po.fxRate) || 0;
  const unused = [...po.orderLines];
  return {
    source: { type: "purchase.order", id: po._id, number: po.name },
    lines: lines.map((line) => {
      const sameItem = (ol: any) => [ol.itemId, ol.productId].some((x) => x && String(x) === String(line.itemId));
      const i = unused.findIndex(sameItem);
      const poLine = i >= 0 ? unused.splice(i, 1)[0] : po.orderLines.find(sameItem);
      if (!poLine) return line;
      const cost = Math.round((poLine.unitPriceMinor ?? Number(poLine.priceUnit) * 100) * (1 - (Number(poLine.discountPct) || 0) / 100) * fxRate);
      return { ...line, sourceLineId: poLine._id, ...(line.unitCostMinor === undefined && cost > 0 ? { unitCostMinor: cost } : {}) };
    }),
  };
}

/**
 * PRC-02 (Cross-module 05 p. 3): Event-driven projection on PO lines whenever an inventory receipt
 * or vendor return linked via `source: { type: "purchase.order", id }` completes validation.
 */
export async function recordPurchaseReceiptOnPo(
  tenantId: string,
  transferDoc: {
    _id: unknown;
    operation: string;
    partyId?: unknown;
    doneAt?: Date;
    source?: { type?: string; id?: unknown };
  },
  validatedLines: Array<{ itemId?: unknown; sourceLineId?: unknown; qtyDone?: number; qtyDemand?: number; overReceiptApproved?: boolean }>,
  session: ClientSession | null,
): Promise<void> {
  if (transferDoc.source?.type !== "purchase.order" || !transferDoc.source?.id) return;
  if (transferDoc.operation !== "receipt" && transferDoc.operation !== "return_out") return;

  const poId = String(transferDoc.source.id);
  if (!mongoose.isValidObjectId(poId)) return;

  const po = await PurchaseOrder.findOne({ _id: poId, tenantId }).session(session ?? null);
  if (!po) {
    throw new KernelError("DOC_NOT_FOUND", `Source purchase order ${poId} not found.`);
  }
  if (po.status === DOCUMENT_STATUS.CANCELLED) {
    throw new KernelError("INVALID_TRANSITION", `Purchase order ${po.name} is cancelled.`);
  }

  const sign = transferDoc.operation === "receipt" ? 1 : -1;
  const doneAt = transferDoc.doneAt ? new Date(transferDoc.doneAt) : new Date();

  for (const l of validatedLines) {
    const qty = Number(l.qtyDone || l.qtyDemand || 0);
    if (!(qty > 0)) continue;

    const poLine =
      (l.sourceLineId && po.orderLines.find((ol) => ol._id && String(ol._id) === String(l.sourceLineId))) ||
      po.orderLines.find((ol) => String(ol.itemId ?? ol.productId) === String(l.itemId));

    if (!poLine) continue;

    const nextReceived = Number((Number(poLine.receivedQty || 0) + sign * qty).toFixed(6));
    const maxAllowed = Number(poLine.productQty || 0) * (1 + Number(poLine.tolerance?.qtyPct ?? 0) / 100);
    if (sign > 0 && nextReceived > maxAllowed && !l.overReceiptApproved) {
      throw new KernelError(
        "GUARD_FAILED",
        `OVER_RECEIPT: received ${nextReceived} exceeds PO ordered ${poLine.productQty} (+${poLine.tolerance?.qtyPct ?? 0}%).`,
        { code: "OVER_RECEIPT", poId, ordered: poLine.productQty, nextReceived },
      );
    }
    poLine.receivedQty = Math.max(0, nextReceived);
  }

  const allReceived = po.orderLines.length > 0 && po.orderLines.every((ol) => Number(ol.receivedQty || 0) >= Number(ol.productQty || 0));
  const someReceived = po.orderLines.some((ol) => Number(ol.receivedQty || 0) > 0);
  if (allReceived) {
    po.status = "received";
  } else if (someReceived) {
    po.status = "partially_received";
  } else {
    po.status = DOCUMENT_STATUS.APPROVED;
  }

  const xferOid = new mongoose.Types.ObjectId(String(transferDoc._id));
  const existingXfers = new Set((po.stockTransferIds ?? []).map(String));
  if (!existingXfers.has(String(xferOid))) {
    po.stockTransferIds = [...(po.stockTransferIds ?? []), xferOid];
  }
  await po.save({ session: session ?? undefined });

  // Update supplier OTIF scorecard cleanly inside the receipt transaction
  const supplierPartyId = po.partyId ?? po.partnerId;
  if (transferDoc.operation === "receipt" && supplierPartyId) {
    const due = po.expectedDeliveryDate ? new Date(po.expectedDeliveryDate) : new Date(new Date(po.dateOrder).getTime() + 14 * 86400_000);
    const onTime = doneAt <= due ? 1 : 0;
    const score = await SupplierScore.findOne({ tenantId, partyId: supplierPartyId, period: "overall" }).session(session ?? null);
    if (!score) {
      const leadDays = Math.max(0, Math.round((doneAt.getTime() - new Date(po.dateOrder).getTime()) / 86400_000));
      await SupplierScore.create(
        [
          {
            tenantId,
            partyId: supplierPartyId,
            period: "overall",
            totalPos: 1,
            onTimeReceipts: onTime,
            otifPct: onTime ? 100 : 0,
            avgLeadTimeDays: leadDays,
            totalSpendMinor: po.totals?.totalMinor ?? Math.round(Number(po.totals?.amountTotal || 0) * 100),
          },
        ],
        { session: session ?? undefined },
      );
    } else {
      const totalPos = score.totalPos + 1;
      const onTimeReceipts = score.onTimeReceipts + onTime;
      const leadDays = Math.max(0, Math.round((doneAt.getTime() - new Date(po.dateOrder).getTime()) / 86400_000));
      score.totalPos = totalPos;
      score.onTimeReceipts = onTimeReceipts;
      score.otifPct = Number(((onTimeReceipts / totalPos) * 100).toFixed(2));
      score.avgLeadTimeDays = Number((((score.avgLeadTimeDays * (totalPos - 1)) + leadDays) / totalPos).toFixed(1));
      await score.save({ session: session ?? undefined });
    }
  }
}

export async function recordRfqReplyEffect(ctx: TransitionContext) {
  const { doc, payload, tenantId, session } = ctx;
  const partyId = String(payload?.partyId || "");
  if (!partyId || !mongoose.isValidObjectId(partyId)) {
    throw new KernelError("VALIDATION_ERROR", "RFQ reply requires partyId.");
  }
  await assertVendorPartyAllowed(tenantId, partyId, session);

  const rawLines = Array.isArray(payload?.lines) ? (payload.lines as any[]) : [];
  if (rawLines.length === 0) {
    throw new KernelError("VALIDATION_ERROR", "RFQ reply requires quoted lines.");
  }

  const normalizedReply = {
    partyId: new mongoose.Types.ObjectId(partyId),
    lines: rawLines.map((rl) => ({
      lineRef: new mongoose.Types.ObjectId(String(rl.lineRef)),
      unitPriceMinor: Math.round(Number(rl.unitPriceMinor ?? (Number(rl.unitPrice ?? 0) * 100))),
      leadTimeDays: Math.max(0, Number(rl.leadTimeDays ?? 7)),
    })),
    terms: payload?.terms ? String(payload.terms) : undefined,
    receivedAt: new Date(),
    ...(payload?.docBlobId && mongoose.isValidObjectId(String(payload.docBlobId))
      ? { docBlobId: new mongoose.Types.ObjectId(String(payload.docBlobId)) }
      : {}),
  };

  const prev = Array.isArray(doc.replies) ? doc.replies.filter((r: any) => String(r.partyId) !== partyId) : [];
  await PurchaseRfq.updateOne(
    { _id: doc._id, tenantId },
    { $set: { replies: [...prev, normalizedReply] } },
    { session: session ?? undefined },
  );
  return { replies: [...prev, normalizedReply] };
}
