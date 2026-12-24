import Product from "@/models/inventory/Product";
import Stock from "@/models/inventory/Stock";
import { kernelStockByWarehouse } from "@/lib/inventory/locations";
import { isKernelModuleEnabled } from "@/lib/platform/featureFlags";
import { EFFECTIVE_QUANTITY, NOT_RESERVED } from "@/lib/inventory/stockQuantity";

/** A product is low when its on-hand quantity across all stock rows is at or below this. */
export const LOW_STOCK_THRESHOLD = 5;

/** The Inventory dashboard's figures, shared with the AI so the two can never disagree. */
export async function inventoryMetrics(tenantId: string) {
  if (await isKernelModuleEnabled(tenantId, "inventory")) {
    const [productCount, rows] = await Promise.all([Product.countDocuments({ tenantId }), kernelStockByWarehouse(tenantId)]);
    const qty = new Map<string, number>();
    for (const r of rows) qty.set(r._id.product, (qty.get(r._id.product) ?? 0) + r.quantity);
    const low = [...qty].map(([_id, quantity]) => ({ _id: _id as unknown, quantity })).filter((r) => r.quantity <= LOW_STOCK_THRESHOLD).sort((a, b) => a.quantity - b.quantity);
    return { productCount, totalValue: rows.reduce((t, r) => t + r.valueMinor, 0) / 100, lowStockCount: low.length, lowestStock: low.slice(0, 10) };
  }
  const [productCount, valueAgg, lowStockAgg] = await Promise.all([
    Product.countDocuments({ tenantId }),
    // Total value: on-hand quantity × standard price
    Stock.aggregate([
      { $match: { tenantId, ...NOT_RESERVED } },
      { $group: { _id: "$product", quantity: { $sum: EFFECTIVE_QUANTITY } } },
      { $lookup: { from: "products", localField: "_id", foreignField: "_id", as: "productDoc" } },
      { $unwind: "$productDoc" },
      { $project: { value: { $multiply: ["$quantity", { $ifNull: ["$productDoc.tab_general_information.standard_price", 0] }] } } },
      { $group: { _id: null, totalValue: { $sum: "$value" } } },
    ]),
    Stock.aggregate([
      { $match: { tenantId, ...NOT_RESERVED } },
      { $group: { _id: "$product", quantity: { $sum: EFFECTIVE_QUANTITY } } },
      { $match: { quantity: { $lte: LOW_STOCK_THRESHOLD } } },
      { $facet: { total: [{ $count: "count" }], lowest: [{ $sort: { quantity: 1 } }, { $limit: 10 }] } },
    ]),
  ]);
  const low = lowStockAgg[0];
  return { productCount, totalValue: valueAgg[0]?.totalValue || 0, lowStockCount: low?.total[0]?.count || 0, lowestStock: (low?.lowest ?? []) as { _id: unknown; quantity: number }[] };
}
