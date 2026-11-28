import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  buildStockByWarehouseData,
  buildWarehouseFilterNames,
} from "@/lib/inventory/warehouseStockView";

const {
  mockAuth,
  mockStockAggregate,
  mockInventoryItemFind,
  mockProductFind,
  mockAlertAggregate,
  mockAlertDistinct,
} = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockStockAggregate: vi.fn(),
  mockInventoryItemFind: vi.fn(),
  mockProductFind: vi.fn(),
  mockAlertAggregate: vi.fn(),
  mockAlertDistinct: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/models/inventory/Stock", () => ({
  default: { aggregate: mockStockAggregate },
}));
vi.mock("@/models/inventory/Product", () => ({
  default: { find: mockProductFind },
}));
vi.mock("@/models/inventory/Warehouse", () => ({ default: {} }));
vi.mock("@/models/inventory/InventoryItem", () => ({
  default: {
    find: mockInventoryItemFind,
    aggregate: mockAlertAggregate,
    distinct: mockAlertDistinct,
  },
}));
vi.mock("@/lib/inventory/stockGuard", () => ({
  checkNegativeStockGuard: vi.fn(),
}));

// Extracted chart-presentation logic matching Dashboard & Analytics donut/top-10 layers
function buildPositiveCategorySlices(items: Array<{ category?: string; quantity: number; totalValue: number }>) {
  const byQty = new Map<string, number>();
  const byVal = new Map<string, number>();
  for (const item of items) {
    const cat = item.category || "General";
    byQty.set(cat, (byQty.get(cat) ?? 0) + item.quantity);
    byVal.set(cat, (byVal.get(cat) ?? 0) + item.totalValue);
  }
  return {
    qtyDonut: Array.from(byQty.entries())
      .filter(([, v]) => v > 0)
      .map(([name, value]) => ({ name, value })),
    valDonut: Array.from(byVal.entries())
      .map(([name, v]) => ({ name, value: Math.round(v) }))
      .filter((d) => d.value > 0),
  };
}

function buildPositiveTop10(items: Array<{ productId: string; name: string; quantity: number; totalValue: number }>) {
  const bySku = new Map<string, { name: string; quantity: number; totalValue: number }>();
  for (const item of items) {
    const cur = bySku.get(item.productId) ?? { name: item.name, quantity: 0, totalValue: 0 };
    cur.quantity += item.quantity;
    cur.totalValue += item.totalValue;
    bySku.set(item.productId, cur);
  }
  const uniqueSkus = Array.from(bySku.values());
  const top10 = uniqueSkus
    .filter((i) => i.quantity > 0)
    .sort((a, b) => b.quantity - a.quantity)
    .slice(0, 10);
  return { uniqueSkus, top10 };
}

describe("Canonical Inventory Source-of-Truth & Signed Reconciliation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue({
      user: { id: "u-1", role: "inventory", tenantId: "tenant-t1" },
    });
  });

  it("returns empty catalogItems when tenant has 0 Products even when InventoryItem exists, preserving { stock, items, catalogItems }", async () => {
    mockStockAggregate.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const legacyItems = [
      { _id: "inv-1", itemCode: "OLD-1", name: "Cleaning Spray", warehouse: "Pune Depot", quantity: 500, totalValue: 50000 },
    ];
    mockInventoryItemFind.mockReturnValue({ lean: vi.fn().mockResolvedValue(legacyItems) });
    mockProductFind.mockReturnValue({ lean: vi.fn().mockResolvedValue([]) });

    const { GET } = await import("@/app/api/inventory/stock/route");
    const res = await GET(new Request("http://localhost/api/inventory/stock"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(mockProductFind).toHaveBeenCalledWith({ tenantId: "tenant-t1" });
    expect(mockInventoryItemFind).toHaveBeenCalledWith({ tenantId: "tenant-t1" });
    expect(body.stock).toEqual({});
    expect(body.items).toEqual(legacyItems);
    expect(body.catalogItems).toEqual([]);
  });

  it("preserves signed single-warehouse negative balances, mixed-sign multi-warehouse stocks, zero-stock placeholders, and exact valuation", async () => {
    // Frame-Neg: -5 in Pune Depot @ ₹1000 = -₹5000
    // Frame-Mixed: +10 in Pune Depot, -4 in Mumbai Hub (net +6) @ ₹10.50 fractional unit price -> +105 + (-42) = ₹63
    // Lens-Zero: no Stock rows -> qty 0 in Main Warehouse @ ₹200 = ₹0
    mockStockAggregate
      .mockResolvedValueOnce([
        { _id: "prod-neg", totalQuantity: -5 },
        { _id: "prod-mixed", totalQuantity: 6 },
      ])
      .mockResolvedValueOnce([
        { _id: { product: "prod-neg", warehouse: "Pune Depot" }, quantity: -5 },
        { _id: { product: "prod-mixed", warehouse: "Pune Depot" }, quantity: 10 },
        { _id: { product: "prod-mixed", warehouse: "Mumbai Hub" }, quantity: -4 },
      ]);
    mockInventoryItemFind.mockReturnValue({
      lean: vi.fn().mockResolvedValue([
        { _id: "inv-stale", itemCode: "SKU-NO-STOCK", warehouse: "Stale Regional Hub", category: "Cases" },
      ]),
    });
    mockProductFind.mockReturnValue({
      lean: vi.fn().mockResolvedValue([
        {
          _id: "prod-zero",
          header: { name: "Zero Stock Lens" },
          tab_general_information: { type: "storable", default_code: "SKU-NO-STOCK", standard_price: 200 },
        },
        {
          _id: "prod-mixed",
          header: { name: "Mixed Frame" },
          tab_general_information: { type: "storable", default_code: "SKU-MIXED", standard_price: 10.5 },
        },
        {
          _id: "prod-neg",
          header: { name: "Negative Frame" },
          tab_general_information: { type: "storable", default_code: "SKU-NEG", standard_price: 1000 },
        },
      ]),
    });

    const { GET } = await import("@/app/api/inventory/stock/route");
    const res = await GET(new Request("http://localhost/api/inventory/stock"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.stock).toEqual({ "prod-neg": -5, "prod-mixed": 6 });
    expect(body.catalogItems).toEqual([
      {
        _id: "prod-zero",
        productId: "prod-zero",
        itemCode: "SKU-NO-STOCK",
        name: "Zero Stock Lens",
        category: "Cases",
        quantity: 0,
        warehouse: "Main Warehouse",
        unitCost: 200,
        totalValue: 0,
        hasStockRecords: false,
      },
      {
        _id: "prod-mixed:Pune Depot",
        productId: "prod-mixed",
        itemCode: "SKU-MIXED",
        name: "Mixed Frame",
        category: "Storable",
        quantity: 10,
        warehouse: "Pune Depot",
        unitCost: 10.5,
        totalValue: 105,
        hasStockRecords: true,
      },
      {
        _id: "prod-mixed:Mumbai Hub",
        productId: "prod-mixed",
        itemCode: "SKU-MIXED",
        name: "Mixed Frame",
        category: "Storable",
        quantity: -4,
        warehouse: "Mumbai Hub",
        unitCost: 10.5,
        totalValue: -42,
        hasStockRecords: true,
      },
      {
        _id: "prod-neg:Pune Depot",
        productId: "prod-neg",
        itemCode: "SKU-NEG",
        name: "Negative Frame",
        category: "Storable",
        quantity: -5,
        warehouse: "Pune Depot",
        unitCost: 1000,
        totalValue: -5000,
        hasStockRecords: true,
      },
    ]);

    // Total Stock = -5 + 10 - 4 = +1 (matches stockMap -5 + 6 = +1)
    const totalCatalogQty = body.catalogItems.reduce((s: number, r: any) => s + r.quantity, 0);
    const totalStockMapQty = Object.values(body.stock as Record<string, number>).reduce((s, q) => s + q, 0);
    expect(totalCatalogQty).toBe(totalStockMapQty);

    // Valuation reconciliation = -5000 + 63 = -4937 (exact signed match with stockMap * unitCost)
    const totalCatalogVal = body.catalogItems.reduce((s: number, r: any) => s + r.totalValue, 0);
    expect(totalCatalogVal).toBe(-4937);

    // Warehouse breakdown reconciles signed totals & excludes zero-stock placeholder from Main Warehouse SKU count
    const breakdown = buildStockByWarehouseData([{ name: "Pune Depot" }, { name: "Mumbai Hub" }], body.catalogItems);
    expect(breakdown).toEqual([
      { warehouse: "Pune Depot", totalItems: 2, totalQuantity: 5, totalValue: -5 }, // (-5000 + 105) / 1000 -> -5K
      { warehouse: "Mumbai Hub", totalItems: 1, totalQuantity: -4, totalValue: 0 }, // -42 / 1000 -> 0K
    ]);
    expect(breakdown.reduce((s, r) => s + r.totalQuantity, 0)).toBe(totalCatalogQty);

    // Positive-only presentation keeps Mixed Frame (+6) and omits negative net Negative Frame (-5)
    const { qtyDonut, valDonut } = buildPositiveCategorySlices(body.catalogItems);
    expect(qtyDonut).toEqual([{ name: "Storable", value: 1 }]);
    expect(valDonut).toEqual([]); // Net Storable val is -4937 <= 0 so omitted from positive pie

    const { uniqueSkus, top10 } = buildPositiveTop10(body.catalogItems);
    expect(uniqueSkus).toHaveLength(3);
    expect(top10.map((i) => i.name)).toEqual(["Mixed Frame"]);
  });

  it("avoids fractional unit price rounding drift across multiple warehouses for one product", async () => {
    // 1 unit @ ₹10.40 in each of 2 warehouses = ₹20.80 total -> ₹21 rounded once (NOT 10 + 10 = ₹20)
    mockStockAggregate
      .mockResolvedValueOnce([{ _id: "p-frac", totalQuantity: 2 }])
      .mockResolvedValueOnce([
        { _id: { product: "p-frac", warehouse: "Warehouse A" }, quantity: 1 },
        { _id: { product: "p-frac", warehouse: "Warehouse B" }, quantity: 1 },
      ]);
    mockInventoryItemFind.mockReturnValue({ lean: vi.fn().mockResolvedValue([]) });
    mockProductFind.mockReturnValue({
      lean: vi.fn().mockResolvedValue([
        {
          _id: "p-frac",
          header: { name: "Fractional SKU" },
          tab_general_information: { type: "consu", default_code: "F-1", standard_price: 10.4 },
        },
      ]),
    });

    const { GET } = await import("@/app/api/inventory/stock/route");
    const body = await (await GET(new Request("http://localhost/api/inventory/stock"))).json();

    expect(body.catalogItems.map((i: any) => i.totalValue)).toEqual([10.4, 10.4]);
    const exactSum = body.catalogItems.reduce((s: number, i: any) => s + i.totalValue, 0);
    expect(Math.round(exactSum)).toBe(21);
  });

  it("enforces tenant isolation on Stock.aggregate match stages and returns 401 when unauthenticated", async () => {
    mockAuth.mockResolvedValueOnce(null);
    const { GET } = await import("@/app/api/inventory/stock/route");
    expect((await GET(new Request("http://localhost/api/inventory/stock"))).status).toBe(401);

    mockAuth.mockResolvedValueOnce({ user: { id: "u-2", role: "inventory", tenantId: "tenant-isolated" } });
    mockStockAggregate.mockResolvedValue([]);
    mockInventoryItemFind.mockReturnValue({ lean: vi.fn().mockResolvedValue([]) });
    mockProductFind.mockReturnValue({ lean: vi.fn().mockResolvedValue([]) });

    const res = await GET(new Request("http://localhost/api/inventory/stock"));
    expect(res.status).toBe(200);
    expect(mockStockAggregate.mock.calls[0][0][0].$match.tenantId).toBe("tenant-isolated");
    expect(mockStockAggregate.mock.calls[1][0][0].$match.tenantId).toBe("tenant-isolated");
    expect(mockProductFind).toHaveBeenCalledWith({ tenantId: "tenant-isolated" });
  });

  it("reconciles Main Warehouse canonical stock alongside configured warehouses without counting zero-stock placeholders", () => {
    const warehouses = [{ name: "Pune Depot" }, { name: "Delhi Hub" }];
    const catalogItems = [
      { productId: "p1", itemCode: "S1", warehouse: "Main Warehouse", quantity: 30, totalValue: 15000, hasStockRecords: true },
      { productId: "p2", itemCode: "S2", warehouse: "Pune Depot", quantity: 20, totalValue: 40000, hasStockRecords: true },
      // Zero-stock Product without Stock rows must NOT increment Main Warehouse totalItems
      { productId: "p3", itemCode: "S3", warehouse: "Main Warehouse", quantity: 0, totalValue: 0, hasStockRecords: false },
    ];

    expect(buildWarehouseFilterNames(warehouses, catalogItems)).toEqual([
      "Pune Depot",
      "Delhi Hub",
      "Main Warehouse",
    ]);

    const breakdown = buildStockByWarehouseData(warehouses, catalogItems);
    expect(breakdown).toEqual([
      { warehouse: "Pune Depot", totalItems: 1, totalQuantity: 20, totalValue: 40 },
      { warehouse: "Delhi Hub", totalItems: 0, totalQuantity: 0, totalValue: 0 },
      { warehouse: "Main Warehouse", totalItems: 1, totalQuantity: 30, totalValue: 15 },
    ]);

    const totalWarehouseQty = breakdown.reduce((sum, r) => sum + r.totalQuantity, 0);
    const totalCatalogQty = catalogItems.reduce((sum, item) => sum + item.quantity, 0);
    expect(totalWarehouseQty).toBe(totalCatalogQty);

    expect(
      buildWarehouseFilterNames(warehouses, [{ warehouse: "Main Warehouse", quantity: 0, totalValue: 0, hasStockRecords: false }]),
    ).toEqual(["Pune Depot", "Delhi Hub"]);
  });

  it("keeps legacy InventoryItem alerts API working cleanly for existing consumers", async () => {
    const chain: any = {
      sort: () => chain,
      lean: vi.fn().mockResolvedValue([{ _id: "a-1", name: "Cleaning Cloth", quantity: 2, reorderLevel: 10 }]),
    };
    mockInventoryItemFind.mockReturnValueOnce(chain);
    mockAlertAggregate.mockResolvedValue([{ total: [{ count: 1 }], outOfStock: [], critical: [], valuation: [{ total: 200 }] }]);
    mockAlertDistinct.mockResolvedValue(["Pune Depot"]);

    const { NextRequest } = await import("next/server");
    const { GET } = await import("@/app/api/inventory/alerts/route");
    const res = await GET(new NextRequest("http://localhost/api/inventory/alerts"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.alerts).toHaveLength(1);
    expect(body.warehouses).toEqual(["Pune Depot"]);
  });
});
