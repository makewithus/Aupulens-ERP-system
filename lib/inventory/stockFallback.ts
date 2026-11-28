/**
 * Selects canonical `Product + Stock` catalog items exclusively.
 * Never falls back to legacy `InventoryItem` rows (`items`) when `catalogItems` is empty.
 */
export function selectInventoryStockItems<T = any>(stockResponse: any): T[] {
  if (Array.isArray(stockResponse)) {
    return stockResponse;
  }
  if (Array.isArray(stockResponse?.catalogItems)) {
    return stockResponse.catalogItems;
  }
  return [];
}

/**
 * Computes fulfilled SKU percentage when catalog items exist; returns `null`
 * when `totalItems <= 0` so empty catalogs do not claim `100%`.
 */
export function computeSkuStockRate(totalItems: number, lowStock: number): number | null {
  if (!Number.isFinite(totalItems) || totalItems <= 0) {
    return null;
  }
  const safeLow = Math.max(0, Number(lowStock) || 0);
  return Math.max(0, Math.min(100, Math.round(((totalItems - safeLow) / totalItems) * 100)));
}
