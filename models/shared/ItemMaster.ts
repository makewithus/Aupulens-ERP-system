import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * PLT-03 (CM03 pp. 6, 33, P2): Canonical Item Master (`item_masters` collection).
 * Uses `item_masters` while legacy `models/manufacturing/Item.ts` still owns `"items"` until Stage 7.
 * Monetary amounts are stored in integer minor units (paise).
 */

export const ITEM_KINDS = ["stock", "consumable", "service", "kit"] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

export const ITEM_TRACKING_MODES = ["none", "lot", "serial"] as const;
export type ItemTrackingMode = (typeof ITEM_TRACKING_MODES)[number];

export const ITEM_VALUATION_METHODS = ["moving_average", "fifo", "standard"] as const;
export type ItemValuationMethod = (typeof ITEM_VALUATION_METHODS)[number];

export const ITEM_MASTER_STATUSES = ["draft", "active", "obsolete"] as const;
export type ItemMasterStatus = (typeof ITEM_MASTER_STATUSES)[number];

export const ITEM_ACCOUNT_SLOTS = ["inventory", "cogs", "revenue", "expense", "wip", "price_variance"] as const;
export type ItemAccountSlot = (typeof ITEM_ACCOUNT_SLOTS)[number];

export interface IUomConversion {
  from: string;
  to: string;
  factor: number;
}

export interface IItemMaster extends Document {
  tenantId: string;
  code: string;
  name: string;
  nameNorm: string;
  kind: ItemKind;
  uom: {
    base: string;
    purchase?: string;
    sales?: string;
    conversions: IUomConversion[];
  };
  tracking: ItemTrackingMode;
  shelfLifeDays?: number;
  valuation: ItemValuationMethod;
  standardCostMinor?: number;
  hsnSac: string;
  gstRate: number;
  cessRate?: number;
  itcEligible: boolean;
  sale: {
    ok: boolean;
    listPriceMinor?: number;
  };
  purchase: {
    ok: boolean;
    leadTimeDays?: number;
    moq?: number;
  };
  manufacture?: {
    bomId?: mongoose.Types.ObjectId;
    routingId?: mongoose.Types.ObjectId;
    make: boolean;
  };
  accounts?: Partial<Record<ItemAccountSlot, mongoose.Types.ObjectId>>;
  categoryId?: mongoose.Types.ObjectId;
  variantOf?: mongoose.Types.ObjectId;
  attributes?: Record<string, string>;
  reorder?: {
    min: number;
    max: number;
    byWarehouse?: Record<string, { min: number; max: number }>;
  };
  status: ItemMasterStatus;
  legacyRefs: {
    productIds: string[];
    inventoryItemIds: string[];
    mfgItemIds: string[];
  };
  createdAt: Date;
  updatedAt: Date;
}

const UomConversionSubSchema = new Schema(
  {
    from: { type: String, required: true, trim: true },
    to: { type: String, required: true, trim: true },
    factor: { type: Number, required: true, min: 1e-9 },
  },
  { _id: false },
);

const ItemMasterSchema = new Schema<IItemMaster>(
  {
    tenantId: { type: String, required: true },
    code: { type: String, required: true, trim: true, uppercase: true },
    name: { type: String, required: true, trim: true },
    nameNorm: { type: String, required: true },
    kind: { type: String, enum: ITEM_KINDS, required: true, default: "stock" },
    uom: {
      base: { type: String, required: true, trim: true, default: "PCS" },
      purchase: { type: String, trim: true },
      sales: { type: String, trim: true },
      conversions: { type: [UomConversionSubSchema], default: [] },
    },
    tracking: { type: String, enum: ITEM_TRACKING_MODES, default: "none" },
    shelfLifeDays: { type: Number, min: 0 },
    valuation: { type: String, enum: ITEM_VALUATION_METHODS, default: "moving_average" },
    standardCostMinor: { type: Number },
    hsnSac: { type: String, required: true, trim: true, default: "0000" },
    gstRate: { type: Number, required: true, default: 0, min: 0 },
    cessRate: { type: Number, min: 0 },
    itcEligible: { type: Boolean, default: true },
    sale: {
      ok: { type: Boolean, default: true },
      listPriceMinor: { type: Number },
    },
    purchase: {
      ok: { type: Boolean, default: true },
      leadTimeDays: { type: Number, min: 0 },
      moq: { type: Number, min: 0 },
    },
    manufacture: {
      bomId: { type: Schema.Types.ObjectId, ref: "BillOfMaterial" },
      routingId: { type: Schema.Types.ObjectId },
      make: { type: Boolean, default: false },
    },
    accounts: {
      inventory: { type: Schema.Types.ObjectId, ref: "Account" },
      cogs: { type: Schema.Types.ObjectId, ref: "Account" },
      revenue: { type: Schema.Types.ObjectId, ref: "Account" },
      expense: { type: Schema.Types.ObjectId, ref: "Account" },
      wip: { type: Schema.Types.ObjectId, ref: "Account" },
      price_variance: { type: Schema.Types.ObjectId, ref: "Account" },
    },
    categoryId: { type: Schema.Types.ObjectId, ref: "ItemCategory" },
    variantOf: { type: Schema.Types.ObjectId, ref: "ItemMaster" },
    attributes: { type: Schema.Types.Mixed },
    reorder: {
      min: { type: Number },
      max: { type: Number },
      byWarehouse: { type: Schema.Types.Mixed },
    },
    status: { type: String, enum: ITEM_MASTER_STATUSES, default: "active" },
    legacyRefs: {
      productIds: { type: [String], default: [] },
      inventoryItemIds: { type: [String], default: [] },
      mfgItemIds: { type: [String], default: [] },
    },
  },
  { collection: "item_masters", timestamps: true },
);

ItemMasterSchema.index({ tenantId: 1, code: 1 }, { unique: true });
ItemMasterSchema.index({ tenantId: 1, hsnSac: 1 });
ItemMasterSchema.index({ tenantId: 1, nameNorm: "text" });

const ItemMaster: Model<IItemMaster> =
  (mongoose.models.ItemMaster as Model<IItemMaster>) ||
  mongoose.model<IItemMaster>("ItemMaster", ItemMasterSchema);

export default ItemMaster;

