import mongoose, { Schema, type Document, type Model } from "mongoose";
import type { ItemValuationMethod, ItemKind } from "./ItemMaster";

/**
 * PLT-03 (CM03 pp. 6, 33): Hierarchical item categories holding default GL accounts and tax defaults.
 * Account resolution order: Item.accounts[slot] -> ItemCategory.accounts[slot] -> tenant AccountRole default.
 */

export interface IItemCategoryAccounts {
  inventory?: mongoose.Types.ObjectId;
  cogs?: mongoose.Types.ObjectId;
  revenue?: mongoose.Types.ObjectId;
  expense?: mongoose.Types.ObjectId;
  wip?: mongoose.Types.ObjectId;
  price_variance?: mongoose.Types.ObjectId;
}

export interface IItemCategory extends Document {
  tenantId: string;
  code: string;
  name: string;
  parentId?: mongoose.Types.ObjectId;
  defaultKind: ItemKind;
  defaultValuation: ItemValuationMethod;
  hsnSac?: string;
  gstRate?: number;
  itcEligible: boolean;
  accounts: IItemCategoryAccounts;
  createdAt: Date;
  updatedAt: Date;
}

const ItemCategorySchema = new Schema<IItemCategory>(
  {
    tenantId: { type: String, required: true, index: true },
    code: { type: String, required: true, trim: true, uppercase: true },
    name: { type: String, required: true, trim: true },
    parentId: { type: Schema.Types.ObjectId, ref: "ItemCategory" },
    defaultKind: {
      type: String,
      enum: ["stock", "consumable", "service", "kit"],
      default: "stock",
    },
    defaultValuation: {
      type: String,
      enum: ["moving_average", "fifo", "standard"],
      default: "moving_average",
    },
    hsnSac: { type: String, trim: true },
    gstRate: { type: Number, min: 0 },
    itcEligible: { type: Boolean, default: true },
    accounts: {
      inventory: { type: Schema.Types.ObjectId, ref: "Account" },
      cogs: { type: Schema.Types.ObjectId, ref: "Account" },
      revenue: { type: Schema.Types.ObjectId, ref: "Account" },
      expense: { type: Schema.Types.ObjectId, ref: "Account" },
      wip: { type: Schema.Types.ObjectId, ref: "Account" },
      price_variance: { type: Schema.Types.ObjectId, ref: "Account" },
    },
  },
  { collection: "item_categories", timestamps: true },
);

ItemCategorySchema.index({ tenantId: 1, code: 1 }, { unique: true });

const ItemCategory: Model<IItemCategory> =
  (mongoose.models.ItemCategory as Model<IItemCategory>) ||
  mongoose.model<IItemCategory>("ItemCategory", ItemCategorySchema);

export default ItemCategory;

