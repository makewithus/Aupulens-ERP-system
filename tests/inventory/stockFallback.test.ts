import { describe, it, expect } from "vitest";
import { computeSkuStockRate, selectInventoryStockItems } from "@/lib/inventory/stockFallback";

describe("Inventory strict canonical Product + Stock selector and fulfillment rate", () => {
  it("never falls back to legacy InventoryItem rows when catalogItems is empty", () => {
    const catalog = [{ _id: "cat-1", name: "Optical Lens" }];
    const legacy = [{ _id: "inv-1", name: "Legacy Case" }];

    expect(selectInventoryStockItems({ catalogItems: catalog, items: legacy })).toEqual(catalog);
    expect(selectInventoryStockItems({ catalogItems: [], items: legacy })).toEqual([]);
    expect(selectInventoryStockItems({ items: legacy })).toEqual([]);
    expect(selectInventoryStockItems(legacy)).toEqual(legacy);
    expect(selectInventoryStockItems(null)).toEqual([]);
    expect(selectInventoryStockItems({})).toEqual([]);
  });

  it("returns null fulfillment rate when totalItems <= 0 and clamps valid percentages", () => {
    expect(computeSkuStockRate(0, 0)).toBeNull();
    expect(computeSkuStockRate(0, 5)).toBeNull();
    expect(computeSkuStockRate(-2, 1)).toBeNull();
    expect(computeSkuStockRate(10, 15)).toBe(0);
    expect(computeSkuStockRate(10, 3)).toBe(70);
    expect(computeSkuStockRate(10, 0)).toBe(100);
  });
});
