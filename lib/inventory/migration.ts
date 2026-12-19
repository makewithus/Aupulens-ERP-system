import mongoose from "mongoose";
import Account from "@/models/finance/Account";
import Organization from "@/models/admin/Organization";
import Batch from "@/models/inventory/Batch";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import Product from "@/models/inventory/Product";
import Stock from "@/models/inventory/Stock";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import StockQuant from "@/models/inventory/StockQuant";
import StockTransfer from "@/models/inventory/StockTransfer";
import ValuationLayer from "@/models/inventory/ValuationLayer";
import Warehouse from "@/models/inventory/Warehouse";
import ItemMaster from "@/models/shared/ItemMaster";
import { getRoleAccount } from "@/lib/accounting/accountRoles";
import { checkExtendedInvariants } from "@/lib/accounting/invariants";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { ensureDefaultLocations, loadInventoryItemMeta } from "@/lib/inventory/locations";
import { EFFECTIVE_QUANTITY, NOT_RESERVED } from "@/lib/inventory/stockQuantity";
import { rebuildStockQuants } from "@/lib/inventory/valuation";
import { createDocument, transition } from "@/lib/kernel";
import type { KernelActor } from "@/lib/kernel/types";

/**
 * INV-10 (Cross-module 06 p. 6): Tenant migration IM1..IM5 from legacy Stock/StockTransfer/Batch
 * into kernel `locations`, `inventory_transfers`, `stock_moves`, `valuation_layers`, and `stock_quants`.
 */

export interface InventoryMigrationReport {
  tenantId: string;
  dryRun: boolean;
  alreadyMigrated: boolean;
  cutOverDate: string;
  clearingAccountId: string | null;
  existingInventoryGlMinor?: number;
  steps: {
    im1_warehouses: number;
    im1_locationsCreatedOrVerified: number;
    im2_itemsWithPositiveStock: number;
    im2_openingTransferNumber: string | null;
    im2_totalOpeningValueMinor: number;
    im3_legacyTransfersMarked: number;
    im4_batchesLinked: number;
    im5_kernelEnabled: boolean;
  };
  invGlCheck?: {
    ok: boolean;
    stockGlMinor: number;
    layerSumMinor: number;
    diffMinor: number;
  };
  previewLines: Array<{
    itemId: string;
    code: string;
    name: string;
    warehouseId: string;
    qty: number;
    unitCostMinor: number;
    valueMinor: number;
    lotId?: string;
  }>;
}

export async function runInventoryMigration(input: {
  tenantId: string;
  actor: KernelActor;
  apply?: boolean;
  cutOverDate?: Date | string;
  openingOffsetAccountId?: string;
}): Promise<InventoryMigrationReport> {
  const { tenantId, actor } = input;
  const apply = Boolean(input.apply);
  const cutOver = input.cutOverDate ? new Date(input.cutOverDate) : new Date();
  if (Number.isNaN(cutOver.getTime())) {
    throw new Error("Invalid cutOverDate.");
  }

  const [org, warehouses, existingOpening, aggregatedStock, legacyTransfersCount, activeBatches] = await Promise.all([
    Organization.findOne({ subdomain: tenantId }).select("settings.kernel.inventory.enabled").lean<any>(),
    Warehouse.find({ tenantId }).sort({ createdAt: 1 }).lean<any[]>(),
    InventoryTransfer.findOne({
      tenantId,
      operation: "adjustment",
      "source.type": "migration",
      "source.number": "IM2-OPENING",
      state: "done",
    })
      .select("number _id")
      .lean<any>(),
    Stock.aggregate([
      { $match: { tenantId, ...NOT_RESERVED } },
      { $group: { _id: { product: "$product", warehouse: "$warehouse" }, qty: { $sum: EFFECTIVE_QUANTITY } } },
      { $match: { qty: { $gt: 0 } } },
    ]),
    StockTransfer.countDocuments({ tenantId, legacy: { $ne: true } }),
    Batch.find({ tenantId, quantity: { $gt: 0 } }).lean<any[]>(),
  ]);

  let clearingAccId = input.openingOffsetAccountId?.trim() || "";
  if (clearingAccId) {
    const acc = await Account.findOne({ _id: clearingAccId, tenantId }).select("_id").lean();
    if (!acc) throw new Error("openingOffsetAccountId does not belong to this tenant.");
  } else {
    // IM2: default to opening-balance clearing / suspense, never P&L inventory_change.
    const suspense = await getRoleAccount(tenantId, "suspense").catch(() => null);
    if (suspense) clearingAccId = String(suspense._id);
  }
  const existingInvGlMinor = (await checkExtendedInvariants(tenantId)).inv8.stockGlMinor ?? 0;

  const whByNameOrCode = new Map<string, string>();
  for (const w of warehouses) {
    if (w.name) whByNameOrCode.set(String(w.name).trim().toLowerCase(), String(w._id));
    if (w.warehouseCode) whByNameOrCode.set(String(w.warehouseCode).trim().toLowerCase(), String(w._id));
    whByNameOrCode.set(String(w._id), String(w._id));
  }
  const defaultWarehouseId = warehouses[0]?._id ? String(warehouses[0]._id) : "";

  // Map existing Batches by product code or productId -> lot _id (IM4 preview/link)
  const productDocs = await Product.find({
    tenantId,
    _id: { $in: aggregatedStock.map((r) => r._id.product).filter(Boolean) },
  }).lean<any[]>();
  const productCodeById = new Map(
    productDocs.map((p) => [String(p._id), String(p.tab_general_information?.default_code || "").trim()]),
  );
  const itemMasters = await ItemMaster.find({ tenantId }).lean<any[]>();
  const masterByCode = new Map(itemMasters.map((m) => [String(m.code).trim().toLowerCase(), m]));
  const masterByLegacyProductId = new Map<string, any>();
  for (const m of itemMasters) {
    for (const pid of m.legacyRefs?.productIds ?? []) {
      masterByLegacyProductId.set(String(pid), m);
    }
  }

  const batchByKey = new Map<string, any>();
  for (const b of activeBatches) {
    const k = String(b.itemCode || "").trim().toLowerCase();
    if (k && !batchByKey.has(k)) batchByKey.set(k, b);
  }

  const previewLines: InventoryMigrationReport["previewLines"] = [];
  for (const row of aggregatedStock) {
    const productId = String(row._id.product);
    const rawWh = row._id.warehouse ? String(row._id.warehouse).trim().toLowerCase() : "";
    const resolvedWh = (rawWh && whByNameOrCode.get(rawWh)) || defaultWarehouseId;
    const master =
      masterByLegacyProductId.get(productId) ||
      (productCodeById.get(productId) ? masterByCode.get(productCodeById.get(productId)!.toLowerCase()) : undefined);
    const targetItemId = master ? String(master._id) : productId;
    const meta = await loadInventoryItemMeta(tenantId, targetItemId);
    if (!meta) continue;

    const qty = Number(row.qty || 0);
    const unitCostMinor = meta.standardCostMinor;
    const valueMinor = Math.round(qty * unitCostMinor);
    const batch = batchByKey.get(meta.code.toLowerCase());

    previewLines.push({
      itemId: meta.id,
      code: meta.code,
      name: meta.name,
      warehouseId: resolvedWh,
      qty,
      unitCostMinor,
      valueMinor,
      ...(batch?._id ? { lotId: String(batch._id) } : {}),
    });
  }

  const totalOpeningValueMinor = previewLines.reduce((s, l) => s + l.valueMinor, 0);

  if (!apply) {
    return {
      tenantId,
      dryRun: true,
      alreadyMigrated: Boolean(existingOpening),
      cutOverDate: cutOver.toISOString(),
      clearingAccountId: clearingAccId || null,
      existingInventoryGlMinor: existingInvGlMinor,
      steps: {
        im1_warehouses: Math.max(1, warehouses.length),
        im1_locationsCreatedOrVerified: Math.max(1, warehouses.length) * 8,
        im2_itemsWithPositiveStock: previewLines.length,
        im2_openingTransferNumber: existingOpening?.number ?? null,
        im2_totalOpeningValueMinor: totalOpeningValueMinor,
        im3_legacyTransfersMarked: legacyTransfersCount,
        im4_batchesLinked: previewLines.filter((l) => Boolean(l.lotId)).length,
        im5_kernelEnabled: Boolean(org?.settings?.kernel?.inventory?.enabled),
      },
      previewLines,
    };
  }

  // Apply IM1..IM5 cleanly and idempotently.
  let locationsCount = 0;
  const locByWh = new Map<string, { warehouseId: mongoose.Types.ObjectId; adjustmentId: mongoose.Types.ObjectId; stockId: mongoose.Types.ObjectId }>();

  const targetWhIds = warehouses.length > 0 ? warehouses.map((w) => String(w._id)) : [undefined];
  for (const wId of targetWhIds) {
    const locRes = await ensureDefaultLocations(tenantId, wId, actor.id);
    locationsCount += locRes.locations.length;
    locByWh.set(String(locRes.warehouseId), {
      warehouseId: locRes.warehouseId,
      adjustmentId: locRes.byKind.adjustment._id as mongoose.Types.ObjectId,
      stockId: locRes.byKind.internal._id as mongoose.Types.ObjectId,
    });
  }
  const fallbackLocEntry = [...locByWh.values()][0];

  let openingTransferNumber: string | null = existingOpening?.number ?? null;
  let batchesLinked = previewLines.filter((l) => Boolean(l.lotId)).length;

  // IM2 + IM4: Idempotent opening adjustment transfer against opening-balance clearing account
  if (!existingOpening && previewLines.length > 0) {
    if (existingInvGlMinor !== 0) {
      throw new Error(
        `Cannot post IM2 opening stock while Inventory GL has a non-zero legacy balance (${existingInvGlMinor}p). Clear or reconcile the legacy balance first.`,
      );
    }
    if (!clearingAccId) {
      throw new Error("Cannot run IM2 opening stock posting without openingOffsetAccountId or suspense clearing account.");
    }
    const groupedByWh = new Map<string, typeof previewLines>();
    for (const pl of previewLines) {
      const whKey = pl.warehouseId && locByWh.has(pl.warehouseId) ? pl.warehouseId : String(fallbackLocEntry.warehouseId);
      const list = groupedByWh.get(whKey) ?? [];
      list.push(pl);
      groupedByWh.set(whKey, list);
    }

    await runFinancialTransaction(async (tx) => {
      const session = tx?.session ?? null;
      for (const [whKey, lines] of groupedByWh.entries()) {
        const locs = locByWh.get(whKey) ?? fallbackLocEntry;
        const created = await createDocument({
          tenantId,
          docType: "inventory.transfer",
          data: {
            operation: "adjustment",
            warehouseId: locs.warehouseId,
            scheduledAt: cutOver,
            source: { type: "migration", number: "IM2-OPENING" },
            lines: lines.map((l) => ({
              itemId: l.itemId,
              qtyDemand: l.qty,
              qtyDone: l.qty,
              fromLocationId: locs.adjustmentId,
              toLocationId: locs.stockId,
              unitCostMinor: l.unitCostMinor,
              valueMinor: l.valueMinor,
              offsetAccountId: clearingAccId,
              ...(l.lotId ? { lotId: l.lotId } : {}),
            })),
          },
          actor,
          idempotencyKey: `im2-opening:create:${tenantId}:${whKey}`,
          session,
        });
        const validated = await transition({
          tenantId,
          docType: "inventory.transfer",
          docId: String((created.doc as any)._id),
          action: "validate",
          actor,
          idempotencyKey: `im2-opening:validate:${tenantId}:${whKey}`,
          session,
        });
        if (!openingTransferNumber) {
          openingTransferNumber = String((validated.doc as any).number);
        }
      }
      await rebuildStockQuants(tenantId, session);
    });
  } else {
    // Re-sync batches onto existing opening moves if rerun idempotently (IM4)
    const layers = await ValuationLayer.countDocuments({ tenantId });
    const quantsCount = await StockQuant.countDocuments({ tenantId });
    if (layers > 0 && quantsCount === 0) {
      await rebuildStockQuants(tenantId);
    }
    batchesLinked = await StockLedgerMove.countDocuments({ tenantId, lotId: { $exists: true } });
  }

  // IM3: Mark historical legacy transfers read-only without synthesizing fake stock_moves.
  const markRes = await StockTransfer.updateMany(
    { tenantId, legacy: { $ne: true } },
    { $set: { legacy: true } },
  );

  // IM5: Enable kernel.inventory.enabled on Organization settings.
  await Organization.updateOne(
    { subdomain: tenantId },
    { $set: { "settings.kernel.inventory.enabled": true } },
  );

  const ext = await checkExtendedInvariants(tenantId);

  return {
    tenantId,
    dryRun: false,
    alreadyMigrated: Boolean(existingOpening),
    cutOverDate: cutOver.toISOString(),
    clearingAccountId: clearingAccId || null,
    steps: {
      im1_warehouses: locByWh.size,
      im1_locationsCreatedOrVerified: locationsCount,
      im2_itemsWithPositiveStock: previewLines.length,
      im2_openingTransferNumber: openingTransferNumber,
      im2_totalOpeningValueMinor: totalOpeningValueMinor,
      im3_legacyTransfersMarked: markRes.modifiedCount ?? 0,
      im4_batchesLinked: batchesLinked,
      im5_kernelEnabled: true,
    },
    invGlCheck: {
      ok: ext.inv8.ok,
      stockGlMinor: ext.inv8.stockGlMinor,
      layerSumMinor: ext.inv8.valuationTotalMinor ?? 0,
      diffMinor: ext.inv8.diffMinor ?? 0,
    },
    previewLines,
  };
}

