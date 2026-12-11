import mongoose from "mongoose";
import ItemMaster, {
  type IItemMaster,
  type ItemAccountSlot,
  type ItemKind,
  type IUomConversion,
} from "@/models/shared/ItemMaster";
import ItemCategory from "@/models/shared/ItemCategory";
import Product from "@/models/inventory/Product";
import MfgItem from "@/models/manufacturing/Item";
import StockMove from "@/models/inventory/StockMove";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import { getRoleAccount, type AccountRoleId } from "@/lib/accounting/accountRoles";
import { normalizePartyName } from "./partyService";

/**
 * PLT-03 (CM03 pp. 6, 32-33, P2): Unified Item Master CRUD, UoM conversion graph,
 * 3-tier account resolution (`item -> category -> tenant role default`), and PM3 backfill.
 */

export class ItemMasterError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ItemMasterError";
  }
}

const SLOT_TO_ROLE: Record<ItemAccountSlot, AccountRoleId> = {
  inventory: "inventory",
  cogs: "cogs",
  revenue: "default_revenue",
  expense: "default_expense",
  wip: "inventory",
  price_variance: "cogs",
};

let itemModelsReady: Promise<void> | null = null;
export async function ensureItemMastersReady(): Promise<void> {
  if (!itemModelsReady) {
    itemModelsReady = Promise.all([ItemMaster.init().catch(() => {}), ItemCategory.init().catch(() => {})])
      .then(() => undefined)
      .catch((err) => {
        itemModelsReady = null;
        throw err;
      });
  }
  return itemModelsReady;
}

export function normalizeItemName(name: string): string {
  return normalizePartyName(name);
}

/**
 * Pure UoM quantity conversion supporting direct edges, reverse edges, and multi-hop BFS across
 * the item's declared `uom.conversions` list (case-insensitive UoM names).
 */
export function convertQuantity(
  uomConfig: { base: string; conversions?: IUomConversion[] },
  qty: number,
  fromUom: string,
  toUom: string,
): { quantity: number; factor: number; from: string; to: string } {
  if (!Number.isFinite(qty)) {
    throw new ItemMasterError("INVALID_QUANTITY", 422, "Quantity must be a finite number.");
  }
  const from = fromUom.trim();
  const to = toUom.trim();
  if (!from || !to) {
    throw new ItemMasterError("INVALID_UOM", 422, "Both source and target UoM names are required.");
  }
  if (from.toLowerCase() === to.toLowerCase()) {
    return { quantity: qty, factor: 1, from, to };
  }

  const adj = new Map<string, Array<{ next: string; factor: number }>>();
  const addEdge = (a: string, b: string, factor: number) => {
    const ka = a.trim().toLowerCase();
    const kb = b.trim().toLowerCase();
    if (!(factor > 0) || !Number.isFinite(factor) || ka === kb) return;
    if (!adj.has(ka)) adj.set(ka, []);
    adj.get(ka)!.push({ next: kb, factor });
  };

  for (const c of uomConfig.conversions ?? []) {
    addEdge(c.from, c.to, c.factor);
    addEdge(c.to, c.from, 1 / c.factor);
  }

  const start = from.toLowerCase();
  const goal = to.toLowerCase();
  const queue: Array<{ node: string; factor: number }> = [{ node: start, factor: 1 }];
  const visited = new Set<string>([start]);

  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const edge of adj.get(cur.node) ?? []) {
      const combined = cur.factor * edge.factor;
      if (edge.next === goal) {
        return {
          quantity: Number((qty * combined).toFixed(6)),
          factor: combined,
          from,
          to,
        };
      }
      if (!visited.has(edge.next)) {
        visited.add(edge.next);
        queue.push({ node: edge.next, factor: combined });
      }
    }
  }

  throw new ItemMasterError(
    "UOM_CONVERSION_NOT_FOUND",
    422,
    `No UoM conversion path from "${from}" to "${to}" on base "${uomConfig.base}".`,
    { from, to, base: uomConfig.base },
  );
}

/**
 * PLT-03 (CM03 p. 6): Exact 3-tier account resolution:
 *  1) item.accounts[slot]
 *  2) item.categoryId -> category.accounts[slot]
 *  3) tenant default via getRoleAccount(tenantId, role)
 */
export async function resolveItemAccount(
  tenantId: string,
  itemOrId: string | Pick<IItemMaster, "_id" | "accounts" | "categoryId">,
  slot: ItemAccountSlot,
): Promise<{
  accountId: string;
  source: "item" | "category" | "tenant_role";
  role?: AccountRoleId;
}> {
  let item: Pick<IItemMaster, "_id" | "accounts" | "categoryId"> | null;
  if (typeof itemOrId === "string") {
    if (!mongoose.Types.ObjectId.isValid(itemOrId)) {
      throw new ItemMasterError("ITEM_NOT_FOUND", 404, `Invalid item id "${itemOrId}".`);
    }
    item = await ItemMaster.findOne({ _id: itemOrId, tenantId }, "_id accounts categoryId").lean();
    if (!item) {
      throw new ItemMasterError("ITEM_NOT_FOUND", 404, `Item "${itemOrId}" not found.`);
    }
  } else {
    item = itemOrId;
  }

  const itemOverride = item.accounts?.[slot];
  if (itemOverride) {
    return { accountId: String(itemOverride), source: "item" };
  }

  if (item.categoryId) {
    const cat = await ItemCategory.findOne({ _id: item.categoryId, tenantId }, "accounts").lean();
    const catOverride = cat?.accounts?.[slot];
    if (catOverride) {
      return { accountId: String(catOverride), source: "category" };
    }
  }

  const role = SLOT_TO_ROLE[slot];
  const roleAcc = await getRoleAccount(tenantId, role);
  const resolvedId = (roleAcc as any)?._id ?? roleAcc;
  return { accountId: String(resolvedId), source: "tenant_role", role };
}

export async function upsertItem(input: {
  tenantId: string;
  code: string;
  name: string;
  kind?: ItemKind;
  uom?: IItemMaster["uom"];
  tracking?: IItemMaster["tracking"];
  shelfLifeDays?: number;
  valuation?: IItemMaster["valuation"];
  standardCostMinor?: number;
  hsnSac?: string;
  gstRate?: number;
  cessRate?: number;
  itcEligible?: boolean;
  sale?: IItemMaster["sale"];
  purchase?: IItemMaster["purchase"];
  manufacture?: IItemMaster["manufacture"];
  accounts?: IItemMaster["accounts"];
  categoryId?: string | mongoose.Types.ObjectId;
  status?: IItemMaster["status"];
}) {
  await ensureItemMastersReady();
  const code = String(input.code || "").trim().toUpperCase();
  const name = String(input.name || "").trim();
  if (!code || !name) {
    throw new ItemMasterError("VALIDATION_ERROR", 422, "Item code and name are required.");
  }

  if (input.valuation === "standard" && input.standardCostMinor === undefined) {
    throw new ItemMasterError(
      "VALIDATION_ERROR",
      422,
      "standardCostMinor is required when valuation is 'standard'.",
    );
  }

  const category =
    input.categoryId && mongoose.Types.ObjectId.isValid(String(input.categoryId))
      ? await ItemCategory.findOne({ _id: input.categoryId, tenantId: input.tenantId }).lean()
      : null;
  if (input.categoryId && !category) {
    throw new ItemMasterError("CATEGORY_NOT_FOUND", 404, "Referenced ItemCategory was not found.");
  }

  const existing = await ItemMaster.findOne({ tenantId: input.tenantId, code }).lean();
  const kind = input.kind ?? existing?.kind ?? category?.defaultKind ?? "stock";
  const valuation = input.valuation ?? existing?.valuation ?? category?.defaultValuation ?? "moving_average";

  const doc = await ItemMaster.findOneAndUpdate(
    { tenantId: input.tenantId, code },
    {
      $set: {
        name,
        nameNorm: normalizeItemName(name),
        kind,
        uom: input.uom ?? existing?.uom ?? { base: "PCS", conversions: [] },
        tracking: input.tracking ?? existing?.tracking ?? "none",
        ...(input.shelfLifeDays !== undefined ? { shelfLifeDays: input.shelfLifeDays } : {}),
        valuation,
        ...(input.standardCostMinor !== undefined ? { standardCostMinor: input.standardCostMinor } : {}),
        hsnSac: input.hsnSac ?? existing?.hsnSac ?? category?.hsnSac ?? "0000",
        gstRate: input.gstRate ?? existing?.gstRate ?? category?.gstRate ?? 0,
        ...(input.cessRate !== undefined ? { cessRate: input.cessRate } : {}),
        itcEligible: input.itcEligible ?? existing?.itcEligible ?? category?.itcEligible ?? true,
        sale: input.sale ?? existing?.sale ?? { ok: true },
        purchase: input.purchase ?? existing?.purchase ?? { ok: true },
        ...(input.manufacture ? { manufacture: input.manufacture } : {}),
        ...(input.accounts ? { accounts: input.accounts } : {}),
        ...(category ? { categoryId: category._id } : {}),
        status: input.status ?? existing?.status ?? "active",
      },
    },
    { upsert: true, new: true, runValidators: true },
  ).lean();

  return { item: doc!, created: !existing };
}

/**
 * PM3 backfill helper (CM03 p. 32): dry-run by default; creates canonical `items` from Sales products
 * and Manufacturing items, forcing `kind: 'stock'` & `valuation: 'moving_average'` when any StockMove or MO references it.
 */
export async function backfillLegacyItems(tenantId: string, opts: { apply?: boolean } = {}) {
  await ensureItemMastersReady();

  const products = await Product.find({ tenantId }).lean<Array<Record<string, any>>>();
  const mfgItems = await MfgItem.find({ tenantId }).lean<Array<Record<string, any>>>();

  const stockMoveProdIds = new Set<string>();
  const moves = await StockMove.find({ tenantId }, "lines.productId").lean<Array<{ lines?: Array<{ productId?: unknown }> }>>();
  for (const m of moves) {
    for (const l of m.lines ?? []) if (l.productId) stockMoveProdIds.add(String(l.productId));
  }
  const moProdIds = new Set(
    (await ManufacturingOrder.distinct("header.productId", { tenantId })).map((id) => String(id)),
  );

  const summary = {
    apply: Boolean(opts.apply),
    productsScanned: products.length,
    mfgItemsScanned: mfgItems.length,
    itemsCreatedOrUpdated: 0,
    promotedToStock: 0,
  };

  if (!opts.apply) return summary;

  for (const p of products) {
    const legacyId = String(p._id);
    const code = (p.tab_general_information?.default_code || `PRD-${legacyId.slice(-6)}`).toUpperCase();
    const isStocked = stockMoveProdIds.has(legacyId) || moProdIds.has(legacyId);
    const legacyType = p.tab_general_information?.type;
    const kind: ItemKind = isStocked
      ? "stock"
      : legacyType === "service"
        ? "service"
        : legacyType === "combo"
          ? "kit"
          : "consumable";

    await upsertItem({
      tenantId,
      code,
      name: p.header?.name || code,
      kind,
      valuation: "moving_average",
      hsnSac: p.tab_general_information?.hsnSacCode || "0000",
      gstRate: Number(p.tab_general_information?.gstRate ?? 0),
      uom: {
        base: p.tab_general_information?.uom || p.tab_general_information?.unit || "PCS",
        conversions: [],
      },
      sale: {
        ok: p.header?.sale_ok ?? true,
        listPriceMinor: Math.round((Number(p.tab_general_information?.list_price) || 0) * 100),
      },
      purchase: { ok: p.header?.purchase_ok ?? true },
      status: p.status === "published" ? "active" : "draft",
    });

    await ItemMaster.updateOne(
      { tenantId, code },
      { $addToSet: { "legacyRefs.productIds": legacyId } },
    );

    summary.itemsCreatedOrUpdated += 1;
    if (isStocked) summary.promotedToStock += 1;
  }

  for (const m of mfgItems) {
    const legacyId = String(m._id);
    const code = (m.sku || `MFG-${legacyId.slice(-6)}`).toUpperCase();
    const kind: ItemKind = m.type === "service" ? "service" : m.inventoryTracking?.enabled ? "stock" : "consumable";

    await upsertItem({
      tenantId,
      code,
      name: m.name || code,
      kind,
      valuation: "moving_average",
      uom: { base: m.unit || "PCS", conversions: [] },
      sale: {
        ok: Boolean(m.salesInfo?.enabled),
        listPriceMinor:
          m.salesInfo?.sellingPrice !== undefined ? Math.round(Number(m.salesInfo.sellingPrice) * 100) : undefined,
      },
      purchase: { ok: Boolean(m.purchaseInfo?.enabled) },
      status: "active",
    });

    await ItemMaster.updateOne(
      { tenantId, code },
      { $addToSet: { "legacyRefs.mfgItemIds": legacyId } },
    );

    summary.itemsCreatedOrUpdated += 1;
  }

  return summary;
}

