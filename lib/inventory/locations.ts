import mongoose, { type ClientSession } from "mongoose";
import Location, { type ILocation, type LocationKind } from "@/models/inventory/Location";
import Warehouse from "@/models/inventory/Warehouse";
import StockQuant from "@/models/inventory/StockQuant";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import ItemMaster from "@/models/shared/ItemMaster";
import Product from "@/models/inventory/Product";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import ValuationLayer from "@/models/inventory/ValuationLayer";
import { getRoleAccount } from "@/lib/accounting/accountRoles";

/**
 * INV-01 & INV-06 (Cross-module 06 pp. 2, 4, 6):
 * Default warehouse/virtual locations, quant queries, and Available-to-Promise (ATP).
 */

export const DEFAULT_LOCATION_SPECS: ReadonlyArray<{ code: string; name: string; kind: LocationKind; sequence: number }> = [
  { code: "STOCK", name: "Main Stock", kind: "internal", sequence: 10 },
  { code: "SUPPLIER", name: "Vendor Location", kind: "supplier", sequence: 1 },
  { code: "CUSTOMER", name: "Customer Location", kind: "customer", sequence: 90 },
  { code: "PRODUCTION", name: "Production Floor", kind: "production", sequence: 50 },
  { code: "SCRAP", name: "Scrap", kind: "scrap", sequence: 99 },
  { code: "TRANSIT", name: "Inter-Warehouse Transit", kind: "transit", sequence: 40 },
  { code: "INSPECTION", name: "Quality Inspection", kind: "inspection", sequence: 20 },
  { code: "ADJUSTMENT", name: "Inventory Adjustment", kind: "adjustment", sequence: 95 },
];

export async function ensureDefaultWarehouse(
  tenantId: string,
  createdBy?: string | mongoose.Types.ObjectId,
  session?: ClientSession | null,
): Promise<{ _id: mongoose.Types.ObjectId; warehouseCode: string; name: string }> {
  const existing = await Warehouse.findOne({ tenantId })
    .sort({ createdAt: 1 })
    .session(session ?? null)
    .lean<{ _id: mongoose.Types.ObjectId; warehouseCode: string; name: string } | null>();
  if (existing) return existing;

  const actorOid = createdBy && mongoose.isValidObjectId(String(createdBy))
    ? new mongoose.Types.ObjectId(String(createdBy))
    : new mongoose.Types.ObjectId();

  const [created] = await Warehouse.create(
    [
      {
        tenantId,
        warehouseCode: "WH-MAIN",
        name: "Main Warehouse",
        capacity: 100000,
        createdBy: actorOid,
      },
    ],
    { session: session ?? undefined },
  );
  return { _id: created._id as mongoose.Types.ObjectId, warehouseCode: created.warehouseCode, name: created.name };
}

export async function ensureDefaultLocations(
  tenantId: string,
  warehouseId?: string | mongoose.Types.ObjectId,
  createdBy?: string | mongoose.Types.ObjectId,
  session?: ClientSession | null,
): Promise<{ warehouseId: mongoose.Types.ObjectId; byKind: Record<string, ILocation>; locations: ILocation[] }> {
  const whId = warehouseId && mongoose.isValidObjectId(String(warehouseId))
    ? new mongoose.Types.ObjectId(String(warehouseId))
    : (await ensureDefaultWarehouse(tenantId, createdBy, session))._id;

  const existing = await Location.find({ tenantId, warehouseId: whId })
    .session(session ?? null)
    .lean<ILocation[]>();
  const existingByCode = new Map(existing.map((l) => [l.code, l]));

  const toCreate = DEFAULT_LOCATION_SPECS.filter((s) => !existingByCode.has(s.code)).map((s) => ({
    tenantId,
    warehouseId: whId,
    code: s.code,
    name: s.name,
    kind: s.kind,
    sequence: s.sequence,
    active: true,
  }));

  if (toCreate.length > 0) {
    await Location.insertMany(toCreate, { session: session ?? undefined, ordered: false }).catch((err) => {
      if ((err as { code?: number })?.code !== 11000) throw err;
    });
  }

  const all = await Location.find({ tenantId, warehouseId: whId })
    .sort({ sequence: 1, code: 1 })
    .session(session ?? null)
    .lean<ILocation[]>();

  const byKind: Record<string, ILocation> = {};
  for (const loc of all) {
    if (!byKind[loc.kind]) byKind[loc.kind] = loc;
  }
  return { warehouseId: whId, byKind, locations: all };
}

export interface QuantSummaryRow {
  itemId: string;
  warehouseId: string;
  locationId: string;
  lotId: string | null;
  onHand: number;
  reserved: number;
  available: number;
  valueMinor: number;
  avgCostMinor: number;
}

export async function getQuantSummary(
  tenantId: string,
  filter: { itemId?: string; warehouseId?: string; locationId?: string; lotId?: string } = {},
  session?: ClientSession | null,
): Promise<QuantSummaryRow[]> {
  const query: Record<string, unknown> = { tenantId };
  if (filter.itemId && mongoose.isValidObjectId(filter.itemId)) query.itemId = new mongoose.Types.ObjectId(filter.itemId);
  if (filter.warehouseId && mongoose.isValidObjectId(filter.warehouseId)) query.warehouseId = new mongoose.Types.ObjectId(filter.warehouseId);
  if (filter.locationId && mongoose.isValidObjectId(filter.locationId)) query.locationId = new mongoose.Types.ObjectId(filter.locationId);
  if (filter.lotId) query.lotKey = filter.lotId;

  const quants = await StockQuant.find(query).session(session ?? null).lean<any[]>();
  return quants.map((q) => ({
    itemId: String(q.itemId),
    warehouseId: String(q.warehouseId),
    locationId: String(q.locationId),
    lotId: q.lotId ? String(q.lotId) : null,
    onHand: Number(q.onHand || 0),
    reserved: Number(q.reserved || 0),
    available: Math.max(0, Number(q.onHand || 0) - Number(q.reserved || 0)),
    valueMinor: Number(q.valueMinor || 0),
    avgCostMinor: Number(q.avgCostMinor || 0),
  }));
}

/** Resolves basic item metadata from `ItemMaster` (preferred) or legacy `Product`. */
export async function loadInventoryItemMeta(
  tenantId: string,
  itemId: string | mongoose.Types.ObjectId,
  session?: ClientSession | null,
): Promise<{
  id: string;
  source: "item_master" | "product";
  code: string;
  name: string;
  baseUom: string;
  conversions: Array<{ from: string; to: string; factor: number }>;
  valuation: "moving_average" | "fifo" | "standard";
  standardCostMinor: number;
  allowNegativeStock: boolean;
  accounts?: Record<string, mongoose.Types.ObjectId>;
  categoryId?: mongoose.Types.ObjectId;
} | null> {
  if (!mongoose.isValidObjectId(String(itemId))) return null;
  const oid = new mongoose.Types.ObjectId(String(itemId));

  const master = await ItemMaster.findOne({ _id: oid, tenantId }).session(session ?? null).lean<any>();
  if (master) {
    return {
      id: String(master._id),
      source: "item_master",
      code: master.code,
      name: master.name,
      baseUom: master.uom?.base || "PCS",
      conversions: master.uom?.conversions ?? [],
      valuation: master.valuation || "moving_average",
      standardCostMinor: Number(master.standardCostMinor || 0),
      allowNegativeStock: false,
      accounts: master.accounts,
      categoryId: master.categoryId,
    };
  }

  const product = await Product.findOne({ _id: oid, tenantId }).session(session ?? null).lean<any>();
  if (product) {
    return {
      id: String(product._id),
      source: "product",
      code: product.tab_general_information?.default_code || String(product._id),
      name: product.header?.name || "Item",
      baseUom: product.tab_general_information?.uom || "PCS",
      conversions: [],
      valuation: "moving_average",
      standardCostMinor: Math.round(Number(product.tab_general_information?.standard_price || 0) * 100),
      allowNegativeStock: Boolean(product.allowNegativeStock),
    };
  }
  return null;
}

/**
 * The stock account of a Product (it has no accounts of its own): finished goods when its first stock was made here,
 * otherwise inventory. Fixed by the first valuation layer, so production, receipts and deliveries of one product
 * always use the same account and it clears to zero. Pass `producing` while the first layer is being made.
 */
export async function productStockAccountId(
  tenantId: string,
  itemId: string,
  session?: ClientSession | null,
  producing = false,
): Promise<string> {
  const first = await ValuationLayer.findOne({ tenantId, itemId: new mongoose.Types.ObjectId(itemId) })
    .sort({ _id: 1 })
    .select("moveId")
    .session(session ?? null)
    .lean<{ moveId: mongoose.Types.ObjectId } | null>();
  let made = !first && producing;
  if (first) {
    const move = await StockLedgerMove.findOne({ _id: first.moveId, tenantId })
      .select("fromLocationId")
      .session(session ?? null)
      .lean<{ fromLocationId: mongoose.Types.ObjectId } | null>();
    made = !!move && !!(await Location.exists({ _id: move.fromLocationId, tenantId, kind: "production" }).session(session ?? null));
  }
  const inventory = () => getRoleAccount(tenantId, "inventory", { session });
  const account = made ? await getRoleAccount(tenantId, "finished_goods", { session }).catch(inventory) : await inventory();
  return String(account._id);
}

/** On-hand quantity per item in the internal locations, all warehouses (kernel stock). */
export async function kernelOnHand(tenantId: string, itemIds: mongoose.Types.ObjectId[]): Promise<Map<string, number>> {
  const internal = await Location.distinct("_id", { tenantId, kind: "internal" });
  const rows = await StockQuant.aggregate<{ _id: mongoose.Types.ObjectId; n: number }>([
    { $match: { tenantId, itemId: { $in: itemIds }, locationId: { $in: internal } } },
    { $group: { _id: "$itemId", n: { $sum: "$onHand" } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r.n]));
}

/** On hand and its cost (from the valuation layers, so it equals the ledger) per item and warehouse name (kernel stock). */
export async function kernelStockByWarehouse(tenantId: string) {
  const byItemAndWarehouse = { _id: { product: "$itemId", warehouse: "$warehouseId" } };
  const [internal, warehouses, layers] = await Promise.all([
    Location.distinct("_id", { tenantId, kind: "internal" }),
    Warehouse.find({ tenantId }).select("name").lean<Array<{ _id: unknown; name?: string }>>(),
    ValuationLayer.aggregate([{ $match: { tenantId } }, { $group: { ...byItemAndWarehouse, n: { $sum: "$valueRemainingMinor" } } }]),
  ]);
  const quants = await StockQuant.aggregate([
    { $match: { tenantId, locationId: { $in: internal } } },
    { $group: { ...byItemAndWarehouse, n: { $sum: "$onHand" } } },
  ]);
  const names = new Map(warehouses.map((w) => [String(w._id), w.name]));
  const key = (id: { product: unknown; warehouse: unknown }) => `${id.product}:${id.warehouse}`;
  const values = new Map(layers.map((l) => [key(l._id), Number(l.n)]));
  return quants.map((q) => ({
    _id: { product: String(q._id.product), warehouse: names.get(String(q._id.warehouse)) },
    quantity: Number(q.n),
    valueMinor: values.get(key(q._id)) ?? 0,
  }));
}

/**
 * INV-06 (Cross-module 06 p. 4, 8): Available-to-Promise (ATP) per item, optional warehouse & cutoff date.
 */
export async function getItemAtp(
  tenantId: string,
  input: { itemId: string; warehouseId?: string; asOfDate?: Date },
): Promise<{
  itemId: string;
  warehouseId: string | null;
  asOfDate: string;
  onHand: number;
  reserved: number;
  available: number;
  incomingScheduled: number;
  outgoingScheduled: number;
  atp: number;
}> {
  const { itemId, warehouseId } = input;
  const asOfDate = input.asOfDate ?? new Date();
  const quants = await getQuantSummary(tenantId, { itemId, warehouseId });
  const onHand = quants.reduce((s, q) => s + q.onHand, 0);
  const reserved = quants.reduce((s, q) => s + q.reserved, 0);
  const available = Math.max(0, onHand - reserved);

  const scheduledTransfers = await InventoryTransfer.find({
    tenantId,
    ...(warehouseId && mongoose.isValidObjectId(warehouseId) ? { warehouseId: new mongoose.Types.ObjectId(warehouseId) } : {}),
    state: { $in: ["draft", "ready", "qc"] },
    scheduledAt: { $lte: asOfDate },
    "lines.itemId": new mongoose.Types.ObjectId(itemId),
  })
    .select("operation state lines")
    .lean<any[]>();

  let incomingScheduled = 0;
  let outgoingScheduled = 0;
  for (const t of scheduledTransfers) {
    for (const l of t.lines ?? []) {
      if (String(l.itemId) !== itemId) continue;
      const qty = Math.max(0, Number(l.qtyDone > 0 ? l.qtyDone : l.qtyDemand || 0));
      if (t.operation === "receipt" || t.operation === "return_in" || t.operation === "mfg_output") {
        incomingScheduled += qty;
      } else if (t.operation === "delivery" || t.operation === "return_out" || t.operation === "mfg_issue") {
        // Ready deliveries are already accounted in `reserved`; only unreserved demand reduces future ATP.
        if (t.state === "draft") outgoingScheduled += qty;
      }
    }
  }

  return {
    itemId,
    warehouseId: warehouseId ?? null,
    asOfDate: asOfDate.toISOString(),
    onHand,
    reserved,
    available,
    incomingScheduled,
    outgoingScheduled,
    atp: Math.max(0, available + incomingScheduled - outgoingScheduled),
  };
}

