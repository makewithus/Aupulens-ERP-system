import mongoose, { type ClientSession } from "mongoose";
import CustomsEntry from "@/models/logistics/CustomsEntry";
import LogisticsShipment, { type ITrackingEvent } from "@/models/logistics/LogisticsShipment";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import ValuationLayer from "@/models/inventory/ValuationLayer";
import PartyRole from "@/models/shared/PartyRole";
import { upsertPartyWithRole } from "@/lib/masters/partyService";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { postEvent, type Actor } from "@/lib/accounting/postEvent";
import { resolveDocumentDimensions } from "@/lib/org/dimensions";
import { splitMinorExact } from "@/lib/inventory/landedCost";
import { syncQuantSlice } from "@/lib/inventory/valuation";
import { enqueueBusinessEvent } from "@/lib/events/outbox";
import { getNextSequenceAtLeast } from "@/lib/sales/invoiceNumbering";
import { isKernelModuleEnabled, isOptionalModuleEnabled } from "@/lib/platform/featureFlags";

export async function assertLogisticsEnabled(tenantId: string, session?: ClientSession | null): Promise<void> {
  const ok =
    (await isOptionalModuleEnabled(tenantId, "logistics", session)) ||
    (await isKernelModuleEnabled(tenantId, "logistics", session));
  if (!ok) {
    throw new LogisticsKernelError("MODULE_DISABLED", 403, "Logistics module is not enabled for this workspace.");
  }
}

/**
 * LOG-01..05 (Cross-module 13, PRD §67.16):
 * Carrier PartyRole linking, strictly computed real transit hours (null when absent),
 * idempotent webhook tracking state machine, and LOG customs duty / freight GL postings
 * with exact ValuationLayer landed-cost tie (INV-GL zero diff).
 */

export class LogisticsKernelError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "LogisticsKernelError";
  }
}

function compactDims(raw: Record<string, string | undefined>): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string" && v.trim()) out[k] = v.trim();
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Transit duration strictly from actual dispatch & delivery timestamps or tracking events.
 * Never invents or extrapolates a duration when either endpoint timestamp is missing.
 */
export function computeTransitHours(input: {
  dispatchedAt?: Date | string | null;
  deliveredAt?: Date | string | null;
  trackingEvents?: Array<{ status: string; at: Date | string }>;
}): number | null {
  let start = input.dispatchedAt ? new Date(input.dispatchedAt) : null;
  let end = input.deliveredAt ? new Date(input.deliveredAt) : null;
  const evs = [...(input.trackingEvents ?? [])].sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());

  if (!start || Number.isNaN(start.getTime())) {
    const firstTransit = evs.find((e) => ["in_transit", "dispatched", "picked_up"].includes(e.status));
    start = firstTransit ? new Date(firstTransit.at) : null;
  }
  if (!end || Number.isNaN(end.getTime())) {
    const deliv = [...evs].reverse().find((e) => e.status === "delivered");
    end = deliv ? new Date(deliv.at) : null;
  }

  if (!start || !end || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
  const diffMs = end.getTime() - start.getTime();
  if (diffMs <= 0) return null;
  return Number((diffMs / 3_600_000).toFixed(2));
}

async function applyLandedMinorToTransfer(input: {
  tenantId: string;
  transferId?: mongoose.Types.ObjectId | string | null;
  amountMinor: number;
  reason: string;
  at: Date;
  session: ClientSession | null;
}): Promise<number> {
  if (!input.transferId || !Number.isInteger(input.amountMinor) || input.amountMinor <= 0) return 0;
  const tOid = new mongoose.Types.ObjectId(String(input.transferId));
  const moves = await StockLedgerMove.find({ tenantId: input.tenantId, transferId: tOid })
    .select("_id")
    .session(input.session)
    .lean<Array<{ _id: unknown }>>();
  if (moves.length === 0) return 0;

  const layers = await ValuationLayer.find({
    tenantId: input.tenantId,
    moveId: { $in: moves.map((m) => m._id) },
    qtyRemaining: { $gt: 0 },
  })
    .sort({ at: 1, _id: 1 })
    .session(input.session)
    .lean<any[]>();
  if (layers.length === 0) return 0;

  const shares = splitMinorExact(
    input.amountMinor,
    layers.map((l) => Math.max(1, Number(l.valueRemainingMinor || 0))),
  );
  const quantTargets = new Map<string, { itemId: mongoose.Types.ObjectId; warehouseId: mongoose.Types.ObjectId; locationId: mongoose.Types.ObjectId }>();

  for (let i = 0; i < layers.length; i++) {
    const delta = shares[i];
    if (delta <= 0) continue;
    const layer = layers[i];
    const qtyRem = Number(layer.qtyRemaining);
    const nextVal = Number(layer.valueRemainingMinor || 0) + delta;
    const nextAdded = Number(layer.landedCostAddedMinor || 0) + delta;
    const nextUnitCost = qtyRem > 0 ? Math.round(nextVal / qtyRem) : Number(layer.unitCostMinor || 0);

    await ValuationLayer.updateOne(
      { _id: layer._id, tenantId: input.tenantId },
      {
        $set: { valueRemainingMinor: nextVal, landedCostAddedMinor: nextAdded, unitCostMinor: nextUnitCost },
        $push: { revaluations: { at: input.at, deltaMinor: delta, reason: input.reason, moveId: layer.moveId } },
      },
      { session: input.session ?? undefined },
    );
    quantTargets.set(`${layer.itemId}:${layer.warehouseId}:${layer.locationId}`, {
      itemId: layer.itemId,
      warehouseId: layer.warehouseId,
      locationId: layer.locationId,
    });
  }

  for (const qt of quantTargets.values()) {
    await syncQuantSlice({ tenantId: input.tenantId, ...qt }, input.session);
  }
  return input.amountMinor;
}

export async function createLogisticsShipment(input: {
  tenantId: string;
  shipmentNumber?: string;
  mode?: "air" | "sea" | "road" | "rail" | "courier";
  direction?: "inbound" | "outbound" | "drop";
  carrierPartyId?: string;
  carrierName?: string;
  customerPartyId?: string;
  transferId?: string;
  poId?: string;
  soId?: string;
  origin: string;
  destination: string;
  awbNumber?: string;
  ewayBillNo?: string;
  ewayBillValidTo?: string | Date;
  goodsValueMinor?: number;
  hsCodes?: string[];
  estimatedDelivery?: string | Date;
  actor: Actor;
  /** Join the caller's transaction (§70 commands). */
  session?: mongoose.ClientSession | null;
}) {
  const session = input.session ?? null;
  let carrierId = input.carrierPartyId && mongoose.isValidObjectId(input.carrierPartyId)
    ? new mongoose.Types.ObjectId(input.carrierPartyId)
    : undefined;
  if (!carrierId && input.carrierName?.trim()) {
    const { party } = await upsertPartyWithRole({
      tenantId: input.tenantId,
      legalName: input.carrierName.trim(),
      role: "carrier",
      actorUserId: input.actor.id,
      enrichFromGsp: false,
      createProposalOnFuzzy: false,
    });
    carrierId = party._id as mongoose.Types.ObjectId;
  }

  const resolvedDims = await resolveDocumentDimensions({
    tenantId: input.tenantId,
    eventType: "logistics.shipment.created",
  });
  const dims = compactDims(resolvedDims.dims);

  const seq = await getNextSequenceAtLeast(input.tenantId, "logistics_shipment", 1, session ?? undefined);
  const shipmentNumber = input.shipmentNumber?.trim() || `SHP-${String(seq).padStart(5, "0")}`;

  const [doc] = await LogisticsShipment.create([{
    tenantId: input.tenantId,
    shipmentNumber,
    mode: input.mode ?? "road",
    direction: input.direction ?? "outbound",
    ...(carrierId ? { carrierPartyId: carrierId } : {}),
    ...(input.customerPartyId && mongoose.isValidObjectId(input.customerPartyId) ? { customerPartyId: input.customerPartyId } : {}),
    ...(input.transferId && mongoose.isValidObjectId(input.transferId) ? { transferId: input.transferId } : {}),
    ...(input.poId && mongoose.isValidObjectId(input.poId) ? { poId: input.poId } : {}),
    ...(input.soId && mongoose.isValidObjectId(input.soId) ? { soId: input.soId } : {}),
    origin: input.origin,
    destination: input.destination,
    awbNumber: input.awbNumber,
    ewayBillNo: input.ewayBillNo,
    ...(input.ewayBillValidTo ? { ewayBillValidTo: new Date(input.ewayBillValidTo) } : {}),
    goodsValueMinor: Math.max(0, Math.round(Number(input.goodsValueMinor ?? 0))),
    hsCodes: input.hsCodes ?? [],
    ...(input.estimatedDelivery ? { estimatedDelivery: new Date(input.estimatedDelivery) } : {}),
    computedTransitHours: null,
    state: "draft",
    ...(dims ? { dims } : {}),
  }], { session });

  await enqueueBusinessEvent({
    tenantId: input.tenantId,
    eventKey: "logistics.shipment.created",
    idempotencyKey: `logistics:shipment:created:${doc._id}`,
    session,
    payload: {
      version: 1,
      documentId: String(doc._id),
      documentNumber: doc.shipmentNumber,
      status: doc.state,
      occurredAt: new Date().toISOString(),
    },
  });

  return doc;
}

export async function recordShipmentTrackingEvent(input: {
  tenantId: string;
  shipmentId: string;
  status: "booked" | "in_transit" | "customs_hold" | "cleared" | "out_for_delivery" | "delivered";
  at?: Date | string;
  location?: string;
  message?: string;
  externalEventId?: string;
}) {
  if (!mongoose.isValidObjectId(input.shipmentId)) {
    throw new LogisticsKernelError("INVALID_ID", 400, "Invalid shipmentId.");
  }
  const shipment = await LogisticsShipment.findOne({ _id: input.shipmentId, tenantId: input.tenantId });
  if (!shipment) throw new LogisticsKernelError("NOT_FOUND", 404, "Logistics shipment not found.");

  if (
    input.externalEventId &&
    shipment.trackingEvents.some((e) => e.externalEventId === input.externalEventId)
  ) {
    return { deduplicated: true, shipment };
  }

  const eventAt = input.at ? new Date(input.at) : new Date();
  if (Number.isNaN(eventAt.getTime())) {
    throw new LogisticsKernelError("INVALID_DATE", 400, "Invalid tracking timestamp.");
  }

  const ev: ITrackingEvent = {
    status: input.status,
    location: input.location,
    message: input.message,
    at: eventAt,
    externalEventId: input.externalEventId,
  };
  shipment.trackingEvents.push(ev);
  shipment.state = input.status;
  if (input.status === "in_transit" && !shipment.dispatchedAt) {
    shipment.dispatchedAt = eventAt;
  }
  if (input.status === "delivered") {
    shipment.deliveredAt = eventAt;
  }
  shipment.computedTransitHours = computeTransitHours({
    dispatchedAt: shipment.dispatchedAt,
    deliveredAt: shipment.deliveredAt,
    trackingEvents: shipment.trackingEvents,
  });
  await shipment.save();

  const evKey =
    input.status === "delivered"
      ? "logistics.shipment.delivered"
      : input.status === "in_transit"
        ? "logistics.shipment.dispatched"
        : "logistics.shipment.tracking_updated";
  await enqueueBusinessEvent({
    tenantId: input.tenantId,
    eventKey: evKey,
    idempotencyKey: `logistics:track:${shipment._id}:${input.externalEventId ?? `${input.status}:${eventAt.toISOString()}`}`,
    payload: {
      version: 1,
      documentId: String(shipment._id),
      documentNumber: shipment.shipmentNumber,
      status: shipment.state,
      occurredAt: eventAt.toISOString(),
    },
  });

  return { deduplicated: false, shipment };
}

export async function assessCustomsEntry(input: {
  tenantId: string;
  customsEntryId: string;
  actor: Actor;
  date?: Date | string;
}) {
  if (!mongoose.isValidObjectId(input.customsEntryId)) {
    throw new LogisticsKernelError("INVALID_ID", 400, "Invalid customsEntryId.");
  }
  const occurredAt = input.date ? new Date(input.date) : new Date();
  const preEntry = await CustomsEntry.findOne({ _id: input.customsEntryId, tenantId: input.tenantId }).lean<any>();
  if (!preEntry) throw new LogisticsKernelError("NOT_FOUND", 404, "Customs entry not found.");
  if (preEntry.state !== "draft" && preEntry.assessedJournalId) {
    return { entry: preEntry, deduped: true };
  }

  let resolvedAuthorityPartyId = preEntry.customsAuthorityPartyId;
  if (!resolvedAuthorityPartyId) {
    const { party } = await upsertPartyWithRole({
      tenantId: input.tenantId,
      legalName: `ICEGATE / ${preEntry.customsOffice}`,
      role: "vendor",
      actorUserId: input.actor.id,
      enrichFromGsp: false,
      createProposalOnFuzzy: false,
    });
    resolvedAuthorityPartyId = party._id as mongoose.Types.ObjectId;
  }

  return runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    const entry = await CustomsEntry.findOne({ _id: input.customsEntryId, tenantId: input.tenantId }).session(session);
    if (!entry) throw new LogisticsKernelError("NOT_FOUND", 404, "Customs entry not found.");
    if (entry.state !== "draft" && entry.assessedJournalId) {
      return { entry, deduped: true };
    }

    const authorityPartyId = entry.customsAuthorityPartyId ?? resolvedAuthorityPartyId;
    entry.customsAuthorityPartyId = authorityPartyId;

    let assessableMinor = 0;
    let bcdMinor = 0;
    let swsMinor = 0;
    let igstMinor = 0;
    if (entry.items.length > 0) {
      for (const item of entry.items) {
        const av = Math.max(0, Math.round(Number(item.assessableValueMinor || 0)));
        const bcd = item.bcdMinor > 0 ? Math.round(item.bcdMinor) : Math.round((av * Number(item.bcdRate || 0)) / 100);
        const sws = item.swsMinor > 0 ? Math.round(item.swsMinor) : Math.round((bcd * Number(item.swsRate ?? 10)) / 100);
        const igstBase = av + bcd + sws;
        const igst = item.igstMinor > 0 ? Math.round(item.igstMinor) : Math.round((igstBase * Number(item.igstRate ?? 18)) / 100);
        item.bcdMinor = bcd;
        item.swsMinor = sws;
        item.igstMinor = igst;
        assessableMinor += av;
        bcdMinor += bcd;
        swsMinor += sws;
        igstMinor += igst;
      }
      entry.assessableValueMinor = assessableMinor;
      entry.bcdMinor = bcdMinor;
      entry.swsMinor = swsMinor;
      entry.igstMinor = igstMinor;
    } else {
      bcdMinor = Math.max(0, Math.round(entry.bcdMinor));
      swsMinor = Math.max(0, Math.round(entry.swsMinor));
      igstMinor = Math.max(0, Math.round(entry.igstMinor));
    }

    const bcdPlusSwsMinor = bcdMinor + swsMinor;
    const totalPayableMinor = bcdPlusSwsMinor + igstMinor;
    if (totalPayableMinor <= 0) {
      throw new LogisticsKernelError("ZERO_DUTY", 422, "Customs assessment total payable must be positive.");
    }

    const linkedTransferId =
      entry.transferId ??
      (entry.shipmentId
        ? (await LogisticsShipment.findOne({ _id: entry.shipmentId, tenantId: input.tenantId }).select("transferId").session(session).lean<any>())?.transferId
        : undefined);

    if (bcdPlusSwsMinor > 0) {
      if (!linkedTransferId) {
        throw new LogisticsKernelError(
          "NO_OPEN_STOCK_LAYERS",
          422,
          "Cannot capitalise customs duty into inventory without a linked receipt transfer.",
        );
      }
      const appliedMinor = await applyLandedMinorToTransfer({
        tenantId: input.tenantId,
        transferId: linkedTransferId,
        amountMinor: bcdPlusSwsMinor,
        reason: `customs:${entry.entryNumber}`,
        at: occurredAt,
        session,
      });
      if (appliedMinor !== bcdPlusSwsMinor) {
        throw new LogisticsKernelError(
          "NO_OPEN_STOCK_LAYERS",
          422,
          "Linked receipt transfer has no open stock layers to absorb customs duty; INV-GL would diverge.",
        );
      }
    }

    const dims = entry.dims instanceof Map ? Object.fromEntries(entry.dims.entries()) : (entry.dims ?? undefined);
    const postRes = await postEvent(
      { tenantId: input.tenantId, actor: input.actor, session },
      {
        type: "logistics.customs.assessed",
        docId: String(entry._id),
        occurredAt,
        payload: {
          docNumber: entry.entryNumber,
          customsAuthorityPartyId: String(authorityPartyId),
          bcdPlusSwsMinor,
          igstMinor,
          totalMinor: totalPayableMinor,
          ...(dims ? { dims } : {}),
        },
      },
    );
    if (!postRes.ok) {
      const err = postRes as { code?: string; detail?: string };
      throw new LogisticsKernelError(err.code ?? "POST_FAILED", 422, err.detail ?? "Customs assessment posting failed.");
    }

    entry.totalLandedDutyMinor = bcdPlusSwsMinor;
    entry.totalPayableMinor = totalPayableMinor;
    entry.state = "assessed";
    entry.assessedAt = occurredAt;
    entry.assessedJournalId = postRes.entryId as mongoose.Types.ObjectId;
    await entry.save({ session: session ?? undefined });

    await enqueueBusinessEvent({
      tenantId: input.tenantId,
      eventKey: "logistics.customs.assessed",
      idempotencyKey: `logistics:customs:assessed:${entry._id}`,
      session,
      payload: {
        version: 1,
        documentId: String(entry._id),
        documentNumber: entry.entryNumber,
        status: "assessed",
        journalEntryId: String(postRes.entryId),
        amountMinor: totalPayableMinor,
        occurredAt: occurredAt.toISOString(),
      },
    });

    return { entry, journalEntryId: postRes.entryId, deduped: false };
  });
}

export async function payCustomsEntry(input: {
  tenantId: string;
  customsEntryId: string;
  actor: Actor;
  date?: Date | string;
}) {
  if (!mongoose.isValidObjectId(input.customsEntryId)) {
    throw new LogisticsKernelError("INVALID_ID", 400, "Invalid customsEntryId.");
  }
  const occurredAt = input.date ? new Date(input.date) : new Date();
  return runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    const entry = await CustomsEntry.findOne({ _id: input.customsEntryId, tenantId: input.tenantId }).session(session);
    if (!entry) throw new LogisticsKernelError("NOT_FOUND", 404, "Customs entry not found.");
    if (entry.state === "paid" || entry.state === "cleared") return { entry, deduped: true };
    if (entry.state !== "assessed") {
      throw new LogisticsKernelError("INVALID_STATE", 422, `Customs entry ${entry.entryNumber} must be assessed before payment.`);
    }

    const postRes = await postEvent(
      { tenantId: input.tenantId, actor: input.actor, session },
      {
        type: "logistics.customs.paid",
        docId: String(entry._id),
        occurredAt,
        payload: {
          docNumber: entry.entryNumber,
          customsAuthorityPartyId: entry.customsAuthorityPartyId ? String(entry.customsAuthorityPartyId) : undefined,
          totalMinor: entry.totalPayableMinor,
        },
      },
    );
    if (!postRes.ok) {
      const err = postRes as { code?: string; detail?: string };
      throw new LogisticsKernelError(err.code ?? "POST_FAILED", 422, err.detail ?? "Logistics posting failed.");
    }

    entry.state = "paid";
    entry.paidAt = occurredAt;
    entry.paidJournalId = postRes.entryId as mongoose.Types.ObjectId;
    await entry.save({ session: session ?? undefined });

    await enqueueBusinessEvent({
      tenantId: input.tenantId,
      eventKey: "logistics.customs.paid",
      idempotencyKey: `logistics:customs:paid:${entry._id}`,
      session,
      payload: {
        version: 1,
        documentId: String(entry._id),
        documentNumber: entry.entryNumber,
        status: "paid",
        journalEntryId: String(postRes.entryId),
        amountMinor: entry.totalPayableMinor,
        occurredAt: occurredAt.toISOString(),
      },
    });

    return { entry, journalEntryId: postRes.entryId, deduped: false };
  });
}

export async function recordLogisticsFreightBill(input: {
  tenantId: string;
  shipmentId: string;
  freightMinor: number;
  gstMinor?: number;
  billRef?: string;
  expenseScope?: "inventory_landed" | "operating_expense";
  date?: Date | string;
  actor: Actor;
}) {
  if (!mongoose.isValidObjectId(input.shipmentId)) {
    throw new LogisticsKernelError("INVALID_ID", 400, "Invalid shipmentId.");
  }
  const occurredAt = input.date ? new Date(input.date) : new Date();
  const freightMinor = Math.round(Number(input.freightMinor || 0));
  const gstMinor = Math.max(0, Math.round(Number(input.gstMinor || 0)));
  if (freightMinor <= 0) throw new LogisticsKernelError("INVALID_AMOUNT", 422, "freightMinor must be positive.");

  const preShipment = await LogisticsShipment.findOne({ _id: input.shipmentId, tenantId: input.tenantId }).lean<any>();
  if (!preShipment) throw new LogisticsKernelError("NOT_FOUND", 404, "Logistics shipment not found.");
  if (preShipment.freightBillJournalId) {
    return { shipment: preShipment, journalEntryId: preShipment.freightBillJournalId, deduped: true };
  }

  let preCarrierPartyId = preShipment.carrierPartyId;
  if (!preCarrierPartyId) {
    const { party } = await upsertPartyWithRole({
      tenantId: input.tenantId,
      legalName: "Default Freight Carrier",
      role: "carrier",
      actorUserId: input.actor.id,
      enrichFromGsp: false,
      createProposalOnFuzzy: false,
    });
    preCarrierPartyId = party._id as mongoose.Types.ObjectId;
  }
  await PartyRole.updateOne(
    { tenantId: input.tenantId, partyId: preCarrierPartyId, role: "vendor" },
    { $setOnInsert: { tenantId: input.tenantId, partyId: preCarrierPartyId, role: "vendor", status: "active" } },
    { upsert: true },
  );

  return runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;
    const shipment = await LogisticsShipment.findOne({ _id: input.shipmentId, tenantId: input.tenantId }).session(session);
    if (!shipment) throw new LogisticsKernelError("NOT_FOUND", 404, "Logistics shipment not found.");
    if (shipment.freightBillJournalId) {
      return { shipment, journalEntryId: shipment.freightBillJournalId, deduped: true };
    }

    const carrierPartyId = shipment.carrierPartyId ?? preCarrierPartyId;
    shipment.carrierPartyId = carrierPartyId;

    const defaultScope = shipment.direction === "inbound" && shipment.transferId ? "inventory_landed" : "operating_expense";
    const expenseScope = input.expenseScope ?? defaultScope;
    if (expenseScope === "inventory_landed") {
      if (shipment.direction !== "inbound" || !shipment.transferId) {
        throw new LogisticsKernelError(
          "INVALID_EXPENSE_SCOPE",
          422,
          "Only inbound shipments linked to a receipt transfer can capitalise freight to inventory.",
        );
      }
      const appliedMinor = await applyLandedMinorToTransfer({
        tenantId: input.tenantId,
        transferId: shipment.transferId,
        amountMinor: freightMinor,
        reason: `freight:${shipment.shipmentNumber}`,
        at: occurredAt,
        session,
      });
      if (appliedMinor !== freightMinor) {
        throw new LogisticsKernelError(
          "NO_OPEN_STOCK_LAYERS",
          422,
          "Linked receipt transfer has no open stock layers to absorb inbound freight; INV-GL would diverge.",
        );
      }
    }

    const totalMinor = freightMinor + gstMinor;
    const postRes = await postEvent(
      { tenantId: input.tenantId, actor: input.actor, session },
      {
        type: "logistics.freight.billed",
        docId: String(shipment._id),
        occurredAt,
        payload: {
          docNumber: input.billRef || shipment.shipmentNumber,
          carrierPartyId: String(carrierPartyId),
          freightMinor,
          gstMinor,
          totalMinor,
          expenseScope,
        },
      },
    );
    if (!postRes.ok) {
      const err = postRes as { code?: string; detail?: string };
      throw new LogisticsKernelError(err.code ?? "POST_FAILED", 422, err.detail ?? "Logistics posting failed.");
    }

    shipment.freightAmountMinor = freightMinor;
    shipment.gstMinor = gstMinor;
    shipment.freightBillJournalId = postRes.entryId as mongoose.Types.ObjectId;
    await shipment.save({ session: session ?? undefined });

    await enqueueBusinessEvent({
      tenantId: input.tenantId,
      eventKey: "logistics.freight.billed",
      idempotencyKey: `logistics:freight:${shipment._id}`,
      session,
      payload: {
        version: 1,
        documentId: String(shipment._id),
        documentNumber: shipment.shipmentNumber,
        journalEntryId: String(postRes.entryId),
        amountMinor: totalMinor,
        occurredAt: occurredAt.toISOString(),
      },
    });

    return { shipment, journalEntryId: postRes.entryId, deduped: false };
  });
}

