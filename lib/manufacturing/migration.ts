import Organization from "@/models/admin/Organization";
import Account from "@/models/finance/Account";
import LedgerBalance from "@/models/finance/LedgerBalance";
import ValuationLayer from "@/models/inventory/ValuationLayer";
import BillOfMaterial from "@/models/manufacturing/BillOfMaterial";
import Bom from "@/models/manufacturing/Bom";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import type { KernelActor } from "@/lib/kernel/types";

/**
 * MFG-08 (Cross-module 10 pp. 5-7): Manufacturing migration MM1..MM4:
 * - MM1: Backfill legacy BillOfMaterial docs into versioned `mfg_boms`
 * - MM2: Preserve historical ManufacturingOrders as `legacy: true` without mutating closed costs
 * - MM3: Tie inventory/WIP ValuationLayers against inventory GL balances (`INV-GL`)
 * - MM4: Enable `settings.kernel.manufacturing.enabled = true` on `apply: true`
 */

export interface MfgMigrationReport {
  tenantId: string;
  dryRun: boolean;
  steps: {
    mm1_legacyBomsMigrated: number;
    mm2_historicalMosMarked: number;
    mm3_stockValuationMinor: number;
    mm3_glInventoryMinor: number;
    mm3_diffMinor: number;
    mm4_kernelEnabled: boolean;
  };
}

export async function runManufacturingMigration(input: {
  tenantId: string;
  actor: KernelActor;
  apply?: boolean;
}): Promise<MfgMigrationReport> {
  const { tenantId } = input;
  const apply = Boolean(input.apply);

  const [org, legacyBoms, existingV2Boms, legacyMos, layers, invAccounts] = await Promise.all([
    Organization.findOne({ subdomain: tenantId }).select("settings.kernel.manufacturing.enabled").lean<any>(),
    BillOfMaterial.find({ tenantId }).lean<any[]>(),
    Bom.find({ tenantId }).select("itemId version number").lean<any[]>(),
    ManufacturingOrder.find({ tenantId, kernelMode: { $ne: true }, legacy: { $ne: true } }).select("_id").lean<any[]>(),
    ValuationLayer.find({ tenantId, qtyRemaining: { $gt: 0 } }).select("valueRemainingMinor").lean<any[]>(),
    Account.find({ tenantId, accountClass: "inventory" }).select("_id").lean<any[]>(),
  ]);

  const knownItemIds = new Set(existingV2Boms.map((b) => String(b.itemId)));
  let mm1Count = 0;
  for (const lb of legacyBoms) {
    const prodId = lb.header?.productId;
    if (!prodId || knownItemIds.has(String(prodId))) continue;
    const validLines = (lb.components_tab ?? []).filter((c: any) => c.productId && Number(c.quantity) > 0);
    if (!validLines.length) continue;
    mm1Count += 1;
    knownItemIds.add(String(prodId));
    if (apply) {
      await Bom.create({
        tenantId,
        number: lb.header?.reference || `BOM-MIG-${String(lb._id).slice(-6).toUpperCase()}`,
        itemId: prodId,
        version: 1,
        bomType: lb.header?.bomType === "kit" ? "kit" : "manufacture",
        qtyBase: Number(lb.header?.quantity || 1),
        active: lb.active !== false,
        lines: validLines.map((c: any) => ({
          itemId: c.productId,
          qtyPer: Number(c.quantity),
          uom: "PCS",
          scrapPct: 0,
        })),
      });
    }
  }

  if (apply && legacyMos.length > 0) {
    await ManufacturingOrder.updateMany(
      { tenantId, kernelMode: { $ne: true } },
      { $set: { legacy: true } },
    );
  }

  const stockValuationMinor = layers.reduce((s, l) => s + Number(l.valueRemainingMinor || 0), 0);
  const invIds = invAccounts.map((a) => a._id);
  const invBals = invIds.length
    ? await LedgerBalance.find({ tenantId, accountId: { $in: invIds } }).select("debitMinor creditMinor").lean<any[]>()
    : [];
  const glInventoryMinor = invBals.reduce((s, b) => s + Number(b.debitMinor || 0) - Number(b.creditMinor || 0), 0);

  if (apply) {
    await Organization.updateOne(
      { subdomain: tenantId },
      { $set: { "settings.kernel.manufacturing.enabled": true } },
    );
  }

  return {
    tenantId,
    dryRun: !apply,
    steps: {
      mm1_legacyBomsMigrated: mm1Count,
      mm2_historicalMosMarked: legacyMos.length,
      mm3_stockValuationMinor: stockValuationMinor,
      mm3_glInventoryMinor: glInventoryMinor,
      mm3_diffMinor: glInventoryMinor - stockValuationMinor,
      mm4_kernelEnabled: apply ? true : Boolean(org?.settings?.kernel?.manufacturing?.enabled),
    },
  };
}

