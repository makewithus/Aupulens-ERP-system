export const DEFAULT_WAREHOUSE_NAME = "Main Warehouse";

/**
 * Normalizes null, undefined, empty, and whitespace-only warehouse names
 * to the canonical `"Main Warehouse"` label.
 */
export function normalizeWarehouseName(value: unknown): string {
  if (value == null) return DEFAULT_WAREHOUSE_NAME;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_WAREHOUSE_NAME;
}

/**
 * MongoDB aggregation `$addFields` stage value that normalizes `$warehouse`
 * consistently before `$group` so null, missing, empty-string, and explicit
 * `"Main Warehouse"` entries merge into one group per product.
 */
export const NORMALIZED_WAREHOUSE_EXPR = {
  $let: {
    vars: {
      trimmed: {
        $trim: {
          input: { $toString: { $ifNull: ["$warehouse", ""] } },
        },
      },
    },
    in: {
      $cond: [{ $eq: ["$$trimmed", ""] }, DEFAULT_WAREHOUSE_NAME, "$$trimmed"],
    },
  },
};

export interface RawWarehouseStockGroup {
  _id?: {
    product?: unknown;
    warehouse?: unknown;
  };
  quantity?: unknown;
}

/**
 * Deduplicates and sums aggregated warehouse stock rows by normalized `(productId, warehouse)`.
 */
export function mergeWarehouseStockRows(
  rows: RawWarehouseStockGroup[],
): Map<string, Array<{ warehouse: string; quantity: number }>> {
  const byProduct = new Map<string, Map<string, number>>();

  for (const row of rows) {
    const pid = String(row._id?.product || "");
    if (!pid) continue;
    const wh = normalizeWarehouseName(row._id?.warehouse);
    const qty = Number(row.quantity) || 0;

    let whMap = byProduct.get(pid);
    if (!whMap) {
      whMap = new Map<string, number>();
      byProduct.set(pid, whMap);
    }
    whMap.set(wh, (whMap.get(wh) ?? 0) + qty);
  }

  const merged = new Map<string, Array<{ warehouse: string; quantity: number }>>();
  for (const [pid, whMap] of byProduct.entries()) {
    merged.set(
      pid,
      Array.from(whMap.entries()).map(([warehouse, quantity]) => ({ warehouse, quantity })),
    );
  }
  return merged;
}

