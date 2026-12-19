import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import Invoice from "@/models/finance/Invoice";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import LandedCost, { LANDED_COST_METHODS, type ILandedCost, type LandedCostMethod } from "@/models/inventory/LandedCost";
import Location from "@/models/inventory/Location";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import ValuationLayer from "@/models/inventory/ValuationLayer";
import { appendAudit } from "@/lib/audit/chain";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { fiscalYearLabel } from "@/lib/accounting/ledgerStore";
import { postEvent, type Actor } from "@/lib/accounting/postEvent";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { enqueueBusinessEvent } from "@/lib/events/outbox";
import { ensureDefaultLocations, loadInventoryItemMeta } from "@/lib/inventory/locations";
import { resolveInventoryGlAccounts } from "@/lib/inventory/transferEngine";
import { InventoryValuationError, syncQuantSlice } from "@/lib/inventory/valuation";
import { getNextSequenceAtLeast } from "@/lib/sales/invoiceNumbering";

/**
 * INV-07 (Cross-module 06 p. 4): Pure exact-paise split of `totalMinor` across weights.
 * Always sums strictly to `totalMinor` with any rounding residue placed on the last positive weight (or last layer).
 */
export function splitMinorExact(totalMinor: number, weights: number[]): number[] {
  if (!Number.isInteger(totalMinor) || totalMinor <= 0) {
    throw new InventoryValuationError(422, "INVALID_AMOUNT", "Landed cost totalMinor must be a positive integer.");
  }
  if (weights.length === 0) {
    throw new InventoryValuationError(422, "NO_TARGET_LAYERS", "At least one target valuation layer is required.");
  }

  const sanitized = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  const sumW = sanitized.reduce((s, w) => s + w, 0);
  const basis = sumW > 0 ? sanitized : weights.map(() => 1);
  const denom = basis.reduce((s, w) => s + w, 0);

  let lastPositiveIdx = basis.length - 1;
  for (let i = basis.length - 1; i >= 0; i--) {
    if (basis[i] > 0) {
      lastPositiveIdx = i;
      break;
    }
  }

  const result = new Array<number>(weights.length).fill(0);
  let allocated = 0;
  for (let i = 0; i < basis.length; i++) {
    if (i === lastPositiveIdx) continue;
    if (basis[i] <= 0) continue;
    const share = Math.round((totalMinor * basis[i]) / denom);
    const bounded = Math.max(0, Math.min(share, totalMinor - allocated));
    result[i] = bounded;
    allocated += bounded;
  }
  result[lastPositiveIdx] = Math.max(0, totalMinor - allocated);
  return result;
}

export interface ApplyLandedCostInput {
  tenantId: string;
  transferIds?: string[];
  poId?: string;
  billId?: string;
  clearingAccountId?: string;
  totalMinor: number;
  method: LandedCostMethod;
  weightsByItemId?: Record<string, number>;
  date?: Date | string;
  actor: Actor;
  idempotencyKey?: string;
}

/**
 * INV-07 (Cross-module 06 p. 4): Applies freight / duty / handling landed cost across open
 * valuation layers of validated transfers inside a single MongoDB transaction and posts
 * `inventory.landed_cost.applied` so Σ(valuation_layers.valueRemainingMinor) stays equal to Stock GL.
 */
export async function applyLandedCost(
  input: ApplyLandedCostInput,
): Promise<{ doc: ILandedCost; deduped: boolean }> {
  const { tenantId } = input;
  if (!tenantId?.trim()) {
    throw new InventoryValuationError(422, "TENANT_REQUIRED", "tenantId is required.");
  }
  if (!LANDED_COST_METHODS.includes(input.method)) {
    throw new InventoryValuationError(422, "INVALID_METHOD", `Unsupported landed cost method "${input.method}".`);
  }
  if (!Number.isInteger(input.totalMinor) || input.totalMinor <= 0) {
    throw new InventoryValuationError(422, "INVALID_AMOUNT", "totalMinor must be a positive integer in paise.");
  }

  let transferIdList = [...new Set((input.transferIds ?? []).map((id) => String(id).trim()).filter(Boolean))];
  if (transferIdList.length === 0 && input.poId?.trim()) {
    if (!mongoose.isValidObjectId(input.poId.trim())) {
      throw new InventoryValuationError(422, "INVALID_PO", "poId is not a valid ObjectId.");
    }
    const poTransfers = await InventoryTransfer.find({
      tenantId,
      "source.type": "purchase.order",
      "source.id": new mongoose.Types.ObjectId(input.poId.trim()),
      state: "done",
    })
      .select("_id")
      .lean<Array<{ _id: unknown }>>();
    transferIdList = poTransfers.map((t) => String(t._id));
  }
  if (transferIdList.length === 0 || transferIdList.some((id) => !mongoose.isValidObjectId(id))) {
    throw new InventoryValuationError(422, "INVALID_TRANSFERS", "At least one valid transferId or done PO is required.");
  }

  const idemKey = input.idempotencyKey?.trim() || undefined;
  if (idemKey) {
    const existing = await LandedCost.findOne({ tenantId, idempotencyKey: idemKey });
    if (existing) return { doc: existing, deduped: true };
  }

  const occurredAt = input.date ? new Date(input.date) : new Date();
  if (Number.isNaN(occurredAt.getTime())) {
    throw new InventoryValuationError(422, "INVALID_DATE", "Invalid landed cost date.");
  }

  const txResult = await runFinancialTransaction(async (tx) => {
    const session = tx?.session ?? null;

    if (idemKey) {
      const existing = await LandedCost.findOne({ tenantId, idempotencyKey: idemKey }).session(session);
      if (existing) return { doc: existing, deduped: true };
    }

    const transferOids = transferIdList.map((id) => new mongoose.Types.ObjectId(id));
    const transfers = await InventoryTransfer.find({ _id: { $in: transferOids }, tenantId })
      .session(session)
      .lean<any[]>();

    if (transfers.length !== transferOids.length) {
      throw new InventoryValuationError(404, "TRANSFER_NOT_FOUND", "One or more target transfers were not found.");
    }
    for (const tr of transfers) {
      if (tr.state !== "done") {
        throw new InventoryValuationError(
          422,
          "TRANSFER_NOT_DONE",
          `Transfer ${tr.number} is ${tr.state}; landed cost can only apply to done transfers.`,
        );
      }
    }

    let billOid: mongoose.Types.ObjectId | undefined;
    let partnerOid: mongoose.Types.ObjectId | undefined;
    let clearingAccIdStr = input.clearingAccountId?.trim() || "";

    if (input.billId?.trim()) {
      if (!mongoose.isValidObjectId(input.billId.trim())) {
        throw new InventoryValuationError(422, "INVALID_BILL", "billId is not a valid ObjectId.");
      }
      billOid = new mongoose.Types.ObjectId(input.billId.trim());
      const bill = await Invoice.findOne({ _id: billOid, tenantId }).session(session).lean<any>();
      if (!bill) throw new InventoryValuationError(404, "BILL_NOT_FOUND", "Vendor bill not found.");
      if (bill.moveType !== "in_invoice") {
        throw new InventoryValuationError(422, "INVALID_BILL_TYPE", "Landed cost bill must be a vendor bill (in_invoice).");
      }
      if (bill.state !== DOCUMENT_STATUS.POSTED) {
        throw new InventoryValuationError(422, "BILL_NOT_POSTED", "Only posted vendor bills can be linked to landed costs.");
      }
      const billCapMinor = Math.round(Number(bill.amountUntaxed ?? bill.amountTotal ?? 0) * 100);
      const priorAgg = await LandedCost.aggregate<{ allocated: number }>([
        { $match: { tenantId, billId: billOid } },
        { $group: { _id: null, allocated: { $sum: "$totalMinor" } } },
      ]).session(session ?? null);
      const alreadyAllocatedMinor = Math.round(Number(priorAgg[0]?.allocated ?? 0));
      if (billCapMinor > 0 && alreadyAllocatedMinor + input.totalMinor > billCapMinor) {
        throw new InventoryValuationError(
          409,
          "LANDED_COST_EXCEEDS_BILL",
          `Landed cost bill ${bill.name ?? billOid} already has ${alreadyAllocatedMinor}p allocated; adding ${input.totalMinor}p exceeds ${billCapMinor}p.`,
        );
      }
      const rawPartner = bill.vendorId ?? bill.partnerId;
      if (rawPartner && mongoose.isValidObjectId(String(rawPartner))) {
        partnerOid = new mongoose.Types.ObjectId(String(rawPartner));
      }
      if (!clearingAccIdStr) {
        const lineAcc = Array.isArray(bill.invoiceLines)
          ? bill.invoiceLines.find((l: any) => l?.accountId && mongoose.isValidObjectId(String(l.accountId)))?.accountId
          : undefined;
        if (lineAcc) clearingAccIdStr = String(lineAcc);
      }
    }

    if (!clearingAccIdStr || !mongoose.isValidObjectId(clearingAccIdStr)) {
      throw new InventoryValuationError(
        422,
        "INVALID_CLEARING_ACCOUNT",
        "clearingAccountId is required (either directly or on the linked vendor bill line).",
      );
    }
    const clearingOid = new mongoose.Types.ObjectId(clearingAccIdStr);
    const clearingAcc = await Account.findOne({ _id: clearingOid, tenantId }).select("_id").session(session).lean();
    if (!clearingAcc) {
      throw new InventoryValuationError(404, "CLEARING_ACCOUNT_NOT_FOUND", "Clearing account not found for tenant.");
    }

    const moves = await StockLedgerMove.find({ tenantId, transferId: { $in: transferOids } })
      .session(session)
      .lean<any[]>();
    const moveIds = moves.map((m) => m._id);
    const transferByMoveId = new Map(moves.map((m) => [String(m._id), m.transferId as mongoose.Types.ObjectId]));

    const openLayers = await ValuationLayer.find({
      tenantId,
      moveId: { $in: moveIds },
      qtyRemaining: { $gt: 0 },
    })
      .sort({ at: 1, _id: 1 })
      .session(session)
      .lean<any[]>();

    if (openLayers.length === 0) {
      throw new InventoryValuationError(
        422,
        "NO_OPEN_LAYERS",
        "No open valuation layers remain on the selected transfers; cannot absorb landed cost into stock value.",
      );
    }

    const fy = fiscalYearLabel(occurredAt);
    const seq = await getNextSequenceAtLeast(tenantId, `inventory_landed_cost:${fy}`, 1, session ?? undefined);
    const docNumber = `LC/${fy}/${String(seq).padStart(5, "0")}`;
    const lcId = new mongoose.Types.ObjectId();

    const locIds = [...new Set(openLayers.map((l) => String(l.locationId)))];
    const locs = await Location.find({ tenantId, _id: { $in: locIds } }).session(session).lean<any[]>();
    const locById = new Map(locs.map((l) => [String(l._id), l]));

    const metaCache = new Map<string, NonNullable<Awaited<ReturnType<typeof loadInventoryItemMeta>>>>();
    const accountsCache = new Map<string, { inventory: string }>();

    const weights: number[] = [];
    for (const layer of openLayers) {
      const itemIdStr = String(layer.itemId);
      let meta = metaCache.get(itemIdStr);
      if (!meta) {
        const loaded = await loadInventoryItemMeta(tenantId, itemIdStr, session);
        if (!loaded) {
          throw new InventoryValuationError(404, "ITEM_NOT_FOUND", `Item ${itemIdStr} on valuation layer not found.`);
        }
        meta = loaded;
        metaCache.set(itemIdStr, meta);
        const gl = await resolveInventoryGlAccounts(tenantId, meta, "cogs", session);
        accountsCache.set(itemIdStr, { inventory: gl.inventory });
      }

      if (input.method === "value") {
        weights.push(Number(layer.valueRemainingMinor || 0));
      } else if (input.method === "qty") {
        weights.push(Number(layer.qtyRemaining || 0));
      } else {
        const w = input.weightsByItemId?.[itemIdStr];
        const unitWeight = w !== undefined && Number(w) > 0 ? Number(w) : 1;
        weights.push(Number(layer.qtyRemaining || 0) * unitWeight);
      }
    }

    const allocated = splitMinorExact(input.totalMinor, weights);
    const allocations: ILandedCost["allocations"] = [];
    const postLines: Array<{
      itemId: string;
      itemCode: string;
      qty: number;
      valueMinor: number;
      dims: Record<string, string>;
      accounts: { inventory: string };
    }> = [];

    const quantSyncKeys = new Set<string>();
    const quantTargets: Array<{ itemId: mongoose.Types.ObjectId; warehouseId: mongoose.Types.ObjectId; locationId: mongoose.Types.ObjectId }> = [];

    for (let i = 0; i < openLayers.length; i++) {
      const layer = openLayers[i];
      const deltaMinor = allocated[i];
      const qtyRemaining = Number(layer.qtyRemaining);
      const prevVal = Number(layer.valueRemainingMinor);
      const nextVal = prevVal + deltaMinor;
      const nextAdded = Number(layer.landedCostAddedMinor || 0) + deltaMinor;
      const nextUnitCost = qtyRemaining > 0 ? Math.round(nextVal / qtyRemaining) : Number(layer.unitCostMinor || 0);

      if (deltaMinor > 0) {
        await ValuationLayer.updateOne(
          { _id: layer._id, tenantId },
          {
            $set: {
              valueRemainingMinor: nextVal,
              landedCostAddedMinor: nextAdded,
              unitCostMinor: nextUnitCost,
            },
            $push: {
              revaluations: {
                at: occurredAt,
                deltaMinor,
                reason: `landed_cost:${docNumber}`,
                moveId: layer.moveId,
              },
            },
          },
          { session: session ?? undefined },
        );

        const qKey = `${String(layer.itemId)}:${String(layer.warehouseId)}:${String(layer.locationId)}`;
        if (!quantSyncKeys.has(qKey)) {
          quantSyncKeys.add(qKey);
          quantTargets.push({
            itemId: layer.itemId,
            warehouseId: layer.warehouseId,
            locationId: layer.locationId,
          });
        }

        const itemIdStr = String(layer.itemId);
        const meta = metaCache.get(itemIdStr)!;
        const gl = accountsCache.get(itemIdStr)!;
        const loc = locById.get(String(layer.locationId));
        const dims: Record<string, string> = {};
        if (loc?.branchId) dims.branchId = String(loc.branchId);
        dims.warehouseId = String(layer.warehouseId);

        postLines.push({
          itemId: itemIdStr,
          itemCode: meta.code,
          qty: qtyRemaining,
          valueMinor: deltaMinor,
          dims,
          accounts: { inventory: gl.inventory },
        });
      }

      const itemMeta = metaCache.get(String(layer.itemId))!;
      allocations.push({
        layerId: layer._id,
        moveId: layer.moveId,
        transferId: transferByMoveId.get(String(layer.moveId)),
        itemId: layer.itemId,
        itemCode: itemMeta.code,
        warehouseId: layer.warehouseId,
        locationId: layer.locationId,
        qtyRemaining,
        weightBasis: weights[i],
        allocatedMinor: deltaMinor,
        previousValueMinor: prevVal,
        newValueMinor: nextVal,
        newUnitCostMinor: nextUnitCost,
      });
    }

    for (const qt of quantTargets) {
      await ensureDefaultLocations(tenantId, String(qt.warehouseId), input.actor.id, session);
      await syncQuantSlice(
        {
          tenantId,
          itemId: qt.itemId,
          warehouseId: qt.warehouseId,
          locationId: qt.locationId,
        },
        session,
      );
    }

    const eventPayload = {
      version: 1,
      docNumber,
      documentId: String(lcId),
      clearingAccountId: String(clearingOid),
      totalMinor: input.totalMinor,
      ...(partnerOid ? { partnerId: String(partnerOid) } : {}),
      lines: postLines,
      occurredAt: occurredAt.toISOString(),
    };

    const postRes = await postEvent(
      { tenantId, actor: input.actor, session },
      {
        type: "inventory.landed_cost.applied",
        version: 1,
        docId: String(lcId),
        docNumber,
        occurredAt,
        module: "inventory",
        eventId: `lc:${String(lcId)}`,
        payload: eventPayload,
      },
    );

    if (postRes.ok === false) {
      throw new InventoryValuationError(422, postRes.code, `Landed cost posting failed: ${postRes.detail}`);
    }

    await enqueueBusinessEvent({
      tenantId,
      eventKey: "inventory.landed_cost.applied",
      idempotencyKey: `inventory.landed_cost.applied:${String(lcId)}`,
      payload: eventPayload,
      session,
    });

    const [created] = await LandedCost.create(
      [
        {
          _id: lcId,
          tenantId,
          number: docNumber,
          transferIds: transferOids,
          ...(billOid ? { billId: billOid } : {}),
          ...(partnerOid ? { partnerId: partnerOid } : {}),
          clearingAccountId: clearingOid,
          method: input.method,
          totalMinor: input.totalMinor,
          date: occurredAt,
          journalEntryId: postRes.entryId,
          ...(idemKey ? { idempotencyKey: idemKey } : {}),
          ...(mongoose.isValidObjectId(input.actor.id) ? { createdBy: new mongoose.Types.ObjectId(input.actor.id) } : {}),
          allocations,
        },
      ],
      { session: session ?? undefined },
    );

    await appendAudit({
      tenantId,
      objectType: "inventory.landed_cost",
      objectId: created._id,
      docNumber,
      action: "apply",
      toState: "applied",
      actor: { kind: input.actor.kind, id: input.actor.id, ...(input.actor.name ? { name: input.actor.name } : {}) },
      after: { method: input.method, totalMinor: input.totalMinor, layersTouched: allocations.length, journalEntryId: String(postRes.entryId) },
      session,
    });

    return { doc: created, deduped: false };
  });

  return txResult;
}

