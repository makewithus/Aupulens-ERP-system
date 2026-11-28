import { normalizeWarehouseName } from "./warehouseNormalization";

export interface WarehouseStockSummaryRow {
  warehouse: string;
  totalItems: number;
  totalQuantity: number;
  totalValue: number; // in thousands (₹K)
}

function itemHasCanonicalWarehouseStock(item: {
  quantity?: unknown;
  totalValue?: unknown;
  hasStockRecords?: boolean;
}): boolean {
  if (typeof item.hasStockRecords === "boolean") {
    return item.hasStockRecords;
  }
  const qty = Number(item?.quantity) || 0;
  const val = Number(item?.totalValue) || 0;
  return qty !== 0 || val !== 0;
}

/**
 * Builds the deduplicated list of warehouse names for filters and charts:
 * all configured Warehouse documents first, followed by any warehouse present
 * on canonical `catalogItems` backed by real Stock rows (e.g. `"Main Warehouse"`).
 */
export function buildWarehouseFilterNames(
  warehouses: ReadonlyArray<{ name?: string }>,
  stockItems: ReadonlyArray<{
    warehouse?: unknown;
    quantity?: unknown;
    totalValue?: unknown;
    hasStockRecords?: boolean;
  }>,
): string[] {
  const names: string[] = [];
  const seen = new Set<string>();

  for (const wh of warehouses || []) {
    const trimmed = String(wh?.name || "").trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    names.push(trimmed);
  }

  for (const item of stockItems || []) {
    if (!itemHasCanonicalWarehouseStock(item)) continue;

    const normalized = normalizeWarehouseName(item?.warehouse);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      names.push(normalized);
    }
  }

  return names;
}

/**
 * Aggregates canonical `catalogItems` by normalized warehouse name using signed
 * quantities and exact valuation sums (`quantity * unitCost`) so warehouse totals
 * reconcile cleanly with Stock Tracking and Inventory Summary.
 */
export function buildStockByWarehouseData(
  warehouses: ReadonlyArray<{ name?: string }>,
  stockItems: ReadonlyArray<{
    productId?: unknown;
    itemCode?: unknown;
    warehouse?: unknown;
    quantity?: unknown;
    totalValue?: unknown;
    hasStockRecords?: boolean;
  }>,
): WarehouseStockSummaryRow[] {
  const warehouseNames = buildWarehouseFilterNames(warehouses, stockItems);

  return warehouseNames.map((whName) => {
    const whStock = (stockItems || []).filter(
      (item) => normalizeWarehouseName(item?.warehouse) === whName,
    );
    const activeStockRows = whStock.filter((item) => itemHasCanonicalWarehouseStock(item));
    const uniqueSkus = new Set(
      activeStockRows.map((item) => String(item?.productId || item?.itemCode || "")).filter(Boolean),
    );
    const totalQuantity = whStock.reduce((sum, item) => sum + (Number(item?.quantity) || 0), 0);
    const rawValuation = whStock.reduce((sum, item) => sum + (Number(item?.totalValue) || 0), 0);
    const totalValue = rawValuation === 0 ? 0 : Math.round(rawValuation / 1000);
    return {
      warehouse: whName,
      totalItems: uniqueSkus.size,
      totalQuantity,
      totalValue: totalValue === 0 ? 0 : totalValue,
    };
  });
}
