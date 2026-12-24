import mongoose from "mongoose";
import Product from "@/models/inventory/Product";
import ItemMaster from "@/models/shared/ItemMaster";

/** Item names by id for list screens, from the item master, else the older product list (as `loadInventoryItemMeta` does for one item). */
export async function itemLabels(tenantId: string, ids: unknown[]): Promise<Map<string, string>> {
  const _id = { $in: [...new Set(ids.map(String))].filter((id) => mongoose.isValidObjectId(id)) };
  if (_id.$in.length === 0) return new Map();
  const [products, masters] = await Promise.all([
    Product.find({ tenantId, _id }).select("name").lean<any[]>(),
    ItemMaster.find({ tenantId, _id }).select("name").lean<any[]>(),
  ]);
  return new Map([...products, ...masters].map((i) => [String(i._id), String(i.name)]));
}
