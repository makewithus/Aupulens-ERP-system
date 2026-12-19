import mongoose, { type ClientSession } from "mongoose";
import ValuationLayer from "@/models/inventory/ValuationLayer";
import StockQuant from "@/models/inventory/StockQuant";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import StockReservation from "@/models/inventory/StockReservation";
import Location from "@/models/inventory/Location";
import type { ItemValuationMethod } from "@/models/shared/ItemMaster";

/**
 * INV-02 & INV-03 (Cross-module 06 pp. 3-4, 7 GT-INV-1):
 * Exact-paise inventory valuation engine (`moving_average`, `fifo`, `standard`)
 * guaranteeing Σ(valuation_layers.valueRemainingMinor) ties to Inventory GL with zero rounding loss.
 */

export class InventoryValuationError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "InventoryValuationError";
  }
}

export interface LayerSnapshot {
  id: string;
  at: Date;
  qtyRemaining: number;
  unitCostMinor: number;
  valueRemainingMinor: number;
}

export interface LayerConsumptionResult {
  method: ItemValuationMethod;
  qtyConsumed: number;
  /** Accounting value posted against COGS (standard cost under `standard`; layer cost otherwise). */
  issueValueMinor: number;
  /** Exact reduction across `valuation_layers.valueRemainingMinor` so inventory GL ties to layers. */
  layerCostMinor: number;
  /** `issueValueMinor - layerCostMinor` (non-zero only for `standard`). */
  varianceMinor: number;
  unitCostMinor: number;
  updatedLayers: Array<{
    id: string;
    qtyDrawn: number;
    qtyRemaining: number;
    valueDeltaMinor: number;
    valueRemainingMinor: number;
  }>;
}

/**
 * Pure valuation math over sorted open layers (`at` ASC, integer paise).
 * Preserves two strict invariants:
 *   1) Exhausted layers (`qtyRemaining === 0`) end with `valueRemainingMinor === 0`.
 *   2) `Σ valueRemainingMinor (after) === Σ valueRemainingMinor (before) - layerCostMinor`.
 */
export function consumeLayersPure(
  rawLayers: LayerSnapshot[],
  qty: number,
  method: ItemValuationMethod,
  standardCostMinor = 0,
): LayerConsumptionResult {
  if (!(qty > 0)) {
    throw new InventoryValuationError(422, "INVALID_QTY", "Consumed quantity must be positive.");
  }

  const ordered = rawLayers
    .filter((l) => l.qtyRemaining > 0)
    .map((l) => ({ ...l }))
    .sort((a, b) => a.at.getTime() - b.at.getTime());

  const totalQty = ordered.reduce((s, l) => s + l.qtyRemaining, 0);
  const totalVal = ordered.reduce((s, l) => s + l.valueRemainingMinor, 0);

  if (qty > totalQty) {
    throw new InventoryValuationError(
      422,
      "INSUFFICIENT_STOCK",
      `INSUFFICIENT_STOCK: requested ${qty}, only ${totalQty} available in open valuation layers.`,
    );
  }

  if (method === "fifo") {
    let need = qty;
    let totalCostMinor = 0;
    const touched = new Map<string, { qtyDrawn: number; valDrawn: number; qtyRem: number; valRem: number }>();

    for (const l of ordered) {
      if (need <= 0) break;
      const draw = Math.min(need, l.qtyRemaining);
      const valDrawn =
        draw === l.qtyRemaining
          ? l.valueRemainingMinor
          : Math.round((l.valueRemainingMinor * draw) / l.qtyRemaining);
      const nextQty = Number((l.qtyRemaining - draw).toFixed(6));
      const nextVal = Math.max(0, l.valueRemainingMinor - valDrawn);
      touched.set(l.id, { qtyDrawn: draw, valDrawn, qtyRem: nextQty, valRem: nextVal });
      totalCostMinor += valDrawn;
      need = Number((need - draw).toFixed(6));
    }

    return {
      method,
      qtyConsumed: qty,
      issueValueMinor: totalCostMinor,
      layerCostMinor: totalCostMinor,
      varianceMinor: 0,
      unitCostMinor: qty > 0 ? Math.round(totalCostMinor / qty) : 0,
      updatedLayers: [...touched.entries()].map(([id, t]) => ({
        id,
        qtyDrawn: t.qtyDrawn,
        qtyRemaining: t.qtyRem,
        valueDeltaMinor: t.valDrawn,
        valueRemainingMinor: t.valRem,
      })),
    };
  }

  if (method === "standard") {
    const fifo = consumeLayersPure(rawLayers, qty, "fifo");
    const stdUnitMinor = Math.max(0, Math.round(standardCostMinor));
    const stdTotalMinor = Math.round(qty * stdUnitMinor);
    return {
      method: "standard",
      qtyConsumed: qty,
      issueValueMinor: stdTotalMinor,
      layerCostMinor: fifo.layerCostMinor,
      varianceMinor: stdTotalMinor - fifo.layerCostMinor,
      unitCostMinor: stdUnitMinor,
      updatedLayers: fifo.updatedLayers,
    };
  }

  // Default: moving average (`Σ valueRemaining / Σ qtyRemaining`), drawing oldest layers physically
  // while keeping remaining total layer value exact (no paise leaked on rounding).
  const layerCostMinor = qty === totalQty ? totalVal : Math.round((totalVal * qty) / totalQty);
  const targetRemainingTotal = totalVal - layerCostMinor;

  let need = qty;
  const working = ordered.map((l) => {
    const draw = need > 0 ? Math.min(need, l.qtyRemaining) : 0;
    need = Number((need - draw).toFixed(6));
    const nextQty = Number((l.qtyRemaining - draw).toFixed(6));
    return {
      id: l.id,
      origQty: l.qtyRemaining,
      origVal: l.valueRemainingMinor,
      drawQty: draw,
      nextQty,
      nextVal: nextQty === 0 ? 0 : l.valueRemainingMinor,
    };
  });

  // Allocate `targetRemainingTotal` across layers still having `nextQty > 0`
  const open = working.filter((w) => w.nextQty > 0);
  if (open.length === 0) {
    // Full depletion: every layer drops to 0 cleanly
  } else {
    const openWeightSum = open.reduce((s, w) => s + w.nextQty, 0);
    // Start proportionally by open qty against open avg, falling back cleanly if layer value differs
    let allocated = 0;
    for (let i = 0; i < open.length; i++) {
      const w = open[i];
      if (i === open.length - 1) {
        w.nextVal = Math.max(0, targetRemainingTotal - allocated);
      } else {
        const share = Math.round((targetRemainingTotal * w.nextQty) / openWeightSum);
        const bounded = Math.max(0, Math.min(share, targetRemainingTotal - allocated));
        w.nextVal = bounded;
        allocated += bounded;
      }
    }
  }

  const changed = working.filter((w) => w.drawQty > 0 || w.nextVal !== w.origVal);
  return {
    method: "moving_average",
    qtyConsumed: qty,
    issueValueMinor: layerCostMinor,
    layerCostMinor,
    varianceMinor: 0,
    unitCostMinor: qty > 0 ? Math.round(layerCostMinor / qty) : 0,
    updatedLayers: changed.map((w) => ({
      id: w.id,
      qtyDrawn: w.drawQty,
      qtyRemaining: w.nextQty,
      valueDeltaMinor: w.origVal - w.nextVal,
      valueRemainingMinor: w.nextVal,
    })),
  };
}

export async function createInboundLayer(
  input: {
    tenantId: string;
    itemId: mongoose.Types.ObjectId;
    warehouseId: mongoose.Types.ObjectId;
    locationId: mongoose.Types.ObjectId;
    moveId: mongoose.Types.ObjectId;
    qtyIn: number;
    valueMinor: number;
    at: Date;
  },
  session: ClientSession | null,
) {
  const unitCostMinor = input.qtyIn > 0 ? Math.round(input.valueMinor / input.qtyIn) : 0;
  const [layer] = await ValuationLayer.create(
    [
      {
        tenantId: input.tenantId,
        itemId: input.itemId,
        warehouseId: input.warehouseId,
        locationId: input.locationId,
        moveId: input.moveId,
        qtyIn: input.qtyIn,
        qtyRemaining: input.qtyIn,
        unitCostMinor,
        valueRemainingMinor: input.valueMinor,
        landedCostAddedMinor: 0,
        revaluations: [],
        at: input.at,
      },
    ],
    { session: session ?? undefined },
  );
  return layer;
}

export async function consumeOutboundLayers(
  input: {
    tenantId: string;
    itemId: mongoose.Types.ObjectId;
    warehouseId: mongoose.Types.ObjectId;
    locationId?: mongoose.Types.ObjectId;
    moveId?: mongoose.Types.ObjectId;
    at?: Date;
    qty: number;
    method: ItemValuationMethod;
    standardCostMinor?: number;
    allowNegativeStock?: boolean;
  },
  session: ClientSession | null,
): Promise<LayerConsumptionResult> {
  const layers = await ValuationLayer.find({
    tenantId: input.tenantId,
    itemId: input.itemId,
    warehouseId: input.warehouseId,
    qtyRemaining: { $gt: 0 },
  })
    .sort({ at: 1, _id: 1 })
    .session(session ?? null)
    .lean<any[]>();

  const snapshots: LayerSnapshot[] = layers.map((l) => ({
    id: String(l._id),
    at: new Date(l.at),
    qtyRemaining: Number(l.qtyRemaining),
    unitCostMinor: Number(l.unitCostMinor),
    valueRemainingMinor: Number(l.valueRemainingMinor),
  }));

  const totalOpenQty = snapshots.reduce((s, l) => s + l.qtyRemaining, 0);
  if (input.qty > totalOpenQty && input.allowNegativeStock) {
    const fallbackUnit =
      totalOpenQty > 0
        ? Math.round(snapshots.reduce((s, l) => s + l.valueRemainingMinor, 0) / totalOpenQty)
        : Math.max(0, Math.round(input.standardCostMinor ?? 0));
    const fullDepletion = totalOpenQty > 0 ? consumeLayersPure(snapshots, totalOpenQty, input.method, input.standardCostMinor) : null;
    for (const u of fullDepletion?.updatedLayers ?? []) {
      await ValuationLayer.updateOne(
        { _id: u.id, tenantId: input.tenantId },
        { $set: { qtyRemaining: u.qtyRemaining, valueRemainingMinor: u.valueRemainingMinor } },
        { session: session ?? undefined },
      );
    }
    const shortQty = input.qty - totalOpenQty;
    const shortVal = Math.round(shortQty * fallbackUnit);
    // Record a negative deficit layer so sum(valuation_layers) continues to match the Inventory GL account.
    if (shortQty > 0) {
      await ValuationLayer.create(
        [
          {
            tenantId: input.tenantId,
            itemId: input.itemId,
            warehouseId: input.warehouseId,
            locationId: input.locationId ?? layers[0]?.locationId ?? input.warehouseId,
            moveId: input.moveId ?? new mongoose.Types.ObjectId(),
            qtyIn: 0,
            qtyRemaining: -shortQty,
            unitCostMinor: fallbackUnit,
            valueRemainingMinor: -shortVal,
            at: input.at ?? new Date(),
          },
        ],
        { session: session ?? undefined },
      );
    }
    return {
      method: input.method,
      qtyConsumed: input.qty,
      issueValueMinor: (fullDepletion?.issueValueMinor ?? 0) + shortVal,
      layerCostMinor: (fullDepletion?.layerCostMinor ?? 0) + shortVal,
      varianceMinor: fullDepletion?.varianceMinor ?? 0,
      unitCostMinor: fallbackUnit,
      updatedLayers: fullDepletion?.updatedLayers ?? [],
    };
  }

  const res = consumeLayersPure(snapshots, input.qty, input.method, input.standardCostMinor);
  for (const u of res.updatedLayers) {
    await ValuationLayer.updateOne(
      { _id: u.id, tenantId: input.tenantId },
      { $set: { qtyRemaining: u.qtyRemaining, valueRemainingMinor: u.valueRemainingMinor } },
      { session: session ?? undefined },
    );
  }
  return res;
}

/**
 * Syncs `stock_quants` incrementally for a single `(tenantId, itemId, warehouseId, locationId, lotId)` slice.
 */
export async function syncQuantSlice(
  input: {
    tenantId: string;
    itemId: mongoose.Types.ObjectId;
    warehouseId: mongoose.Types.ObjectId;
    locationId: mongoose.Types.ObjectId;
    lotId?: mongoose.Types.ObjectId;
    onHandDelta?: number;
    reservedDelta?: number;
  },
  session: ClientSession | null,
) {
  const lotKey = input.lotId ? String(input.lotId) : "default";
  const whLayers = await ValuationLayer.find({
    tenantId: input.tenantId,
    itemId: input.itemId,
    warehouseId: input.warehouseId,
    qtyRemaining: { $ne: 0 },
  })
    .session(session ?? null)
    .lean<any[]>();

  const layerQty = whLayers.reduce((s, l) => s + Number(l.qtyRemaining || 0), 0);
  const layerVal = whLayers.reduce((s, l) => s + Number(l.valueRemainingMinor || 0), 0);
  const avgCostMinor = layerQty > 0 ? Math.round(layerVal / layerQty) : 0;

  const current = await StockQuant.findOne({
    tenantId: input.tenantId,
    itemId: input.itemId,
    locationId: input.locationId,
    lotKey,
  })
    .session(session ?? null)
    .lean<any>();

  const nextOnHand = Number((Number(current?.onHand || 0) + (input.onHandDelta ?? 0)).toFixed(6));
  const nextReserved = Math.max(0, Number((Number(current?.reserved || 0) + (input.reservedDelta ?? 0)).toFixed(6)));
  const locLayers = whLayers.filter((l) => String(l.locationId) === String(input.locationId));
  const valueMinor = locLayers.length
    ? locLayers.reduce((s, l) => s + Number(l.valueRemainingMinor || 0), 0)
    : Math.max(0, Math.round(nextOnHand * avgCostMinor));

  await StockQuant.findOneAndUpdate(
    {
      tenantId: input.tenantId,
      itemId: input.itemId,
      locationId: input.locationId,
      lotKey,
    },
    {
      $set: {
        tenantId: input.tenantId,
        itemId: input.itemId,
        warehouseId: input.warehouseId,
        locationId: input.locationId,
        ...(input.lotId ? { lotId: input.lotId } : {}),
        lotKey,
        onHand: nextOnHand,
        reserved: nextReserved,
        valueMinor,
        avgCostMinor,
      },
    },
    { upsert: true, new: true, session: session ?? undefined },
  );
}

/**
 * Rebuilds `stock_quants` from scratch from `stock_moves`, active `reservations`, and `valuation_layers`.
 */
export async function rebuildStockQuants(
  tenantId: string,
  session: ClientSession | null = null,
): Promise<{ rebuiltCount: number }> {
  const [locations, moves, layers, reservations] = await Promise.all([
    Location.find({ tenantId }).session(session ?? null).lean<any[]>(),
    StockLedgerMove.find({ tenantId }).session(session ?? null).lean<any[]>(),
    ValuationLayer.find({ tenantId, qtyRemaining: { $ne: 0 } }).session(session ?? null).lean<any[]>(),
    StockReservation.find({ tenantId, state: "active" }).session(session ?? null).lean<any[]>(),
  ]);

  const locById = new Map(locations.map((l) => [String(l._id), l]));
  const map = new Map<string, {
    itemId: mongoose.Types.ObjectId;
    warehouseId: mongoose.Types.ObjectId;
    locationId: mongoose.Types.ObjectId;
    lotId?: mongoose.Types.ObjectId;
    lotKey: string;
    onHand: number;
    reserved: number;
  }>();

  const touch = (
    itemId: mongoose.Types.ObjectId,
    warehouseId: mongoose.Types.ObjectId,
    locationId: mongoose.Types.ObjectId,
    lotId?: mongoose.Types.ObjectId,
  ) => {
    const lotKey = lotId ? String(lotId) : "default";
    const key = `${String(itemId)}:${String(locationId)}:${lotKey}`;
    let cur = map.get(key);
    if (!cur) {
      cur = { itemId, warehouseId, locationId, ...(lotId ? { lotId } : {}), lotKey, onHand: 0, reserved: 0 };
      map.set(key, cur);
    }
    return cur;
  };

  for (const m of moves) {
    const fromLoc = locById.get(String(m.fromLocationId));
    const toLoc = locById.get(String(m.toLocationId));
    if (fromLoc?.kind === "internal") {
      touch(m.itemId, fromLoc.warehouseId, fromLoc._id, m.lotId).onHand -= Number(m.qty || 0);
    }
    if (toLoc?.kind === "internal") {
      touch(m.itemId, toLoc.warehouseId, toLoc._id, m.lotId).onHand += Number(m.qty || 0);
    }
  }

  for (const r of reservations) {
    const loc = locById.get(String(r.locationId));
    if (loc?.kind === "internal") {
      touch(r.itemId, loc.warehouseId, loc._id, r.lotId).reserved += Number(r.qty || 0);
    }
  }

  const valByWhItem = new Map<string, { qty: number; val: number }>();
  const valByLocItem = new Map<string, number>();
  for (const l of layers) {
    const whKey = `${String(l.itemId)}:${String(l.warehouseId)}`;
    const prev = valByWhItem.get(whKey) ?? { qty: 0, val: 0 };
    prev.qty += Number(l.qtyRemaining || 0);
    prev.val += Number(l.valueRemainingMinor || 0);
    valByWhItem.set(whKey, prev);

    const locKey = `${String(l.itemId)}:${String(l.locationId)}`;
    valByLocItem.set(locKey, (valByLocItem.get(locKey) ?? 0) + Number(l.valueRemainingMinor || 0));
  }

  await StockQuant.deleteMany({ tenantId }, { session: session ?? undefined });
  const docs = [...map.values()].map((q) => {
    const whStat = valByWhItem.get(`${String(q.itemId)}:${String(q.warehouseId)}`);
    const avgCostMinor = whStat && whStat.qty > 0 ? Math.round(whStat.val / whStat.qty) : 0;
    const locVal = valByLocItem.get(`${String(q.itemId)}:${String(q.locationId)}`) ?? Math.max(0, Math.round(q.onHand * avgCostMinor));
    return {
      tenantId,
      itemId: q.itemId,
      warehouseId: q.warehouseId,
      locationId: q.locationId,
      ...(q.lotId ? { lotId: q.lotId } : {}),
      lotKey: q.lotKey,
      onHand: Number(q.onHand.toFixed(6)),
      reserved: Number(q.reserved.toFixed(6)),
      valueMinor: locVal,
      avgCostMinor,
    };
  });

  if (docs.length > 0) {
    await StockQuant.insertMany(docs, { session: session ?? undefined });
  }
  return { rebuiltCount: docs.length };
}

