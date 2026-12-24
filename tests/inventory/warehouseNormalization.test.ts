import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  DEFAULT_WAREHOUSE_NAME,
  mergeWarehouseStockRows,
  NORMALIZED_WAREHOUSE_EXPR,
  normalizeWarehouseName,
} from "@/lib/inventory/warehouseNormalization";

const {
  mockAuth,
  mockStockAggregate,
  mockInventoryItemFind,
  mockProductFind,
} = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockStockAggregate: vi.fn(),
  mockInventoryItemFind: vi.fn(),
  mockProductFind: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/platform/featureFlags", async (orig) => ({ ...(await orig<object>()), isKernelModuleEnabled: async () => false })); // no database here
vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/models/inventory/Stock", () => ({
  default: { aggregate: mockStockAggregate },
}));
vi.mock("@/models/inventory/Product", () => ({
  default: { find: mockProductFind },
}));
vi.mock("@/models/inventory/Warehouse", () => ({ default: {} }));
vi.mock("@/models/inventory/InventoryItem", () => ({
  default: { find: mockInventoryItemFind },
}));
vi.mock("@/lib/inventory/stockGuard", () => ({
  checkNegativeStockGuard: vi.fn(),
}));

describe("FIX 3 — Main Warehouse normalization and aggregation deduplication", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("normalizes null, undefined, empty, and whitespace-only warehouse names to Main Warehouse", () => {
    expect(normalizeWarehouseName(null)).toBe(DEFAULT_WAREHOUSE_NAME);
    expect(normalizeWarehouseName(undefined)).toBe(DEFAULT_WAREHOUSE_NAME);
    expect(normalizeWarehouseName("")).toBe(DEFAULT_WAREHOUSE_NAME);
    expect(normalizeWarehouseName("   ")).toBe(DEFAULT_WAREHOUSE_NAME);
    expect(normalizeWarehouseName("  Main Warehouse  ")).toBe("Main Warehouse");
    expect(normalizeWarehouseName("Mumbai Hub")).toBe("Mumbai Hub");
  });

  it("merges duplicate ungrouped null/empty/Main Warehouse rows into a single entry per product", () => {
    const merged = mergeWarehouseStockRows([
      { _id: { product: "p1", warehouse: null }, quantity: 10 },
      { _id: { product: "p1", warehouse: "" }, quantity: 15 },
      { _id: { product: "p1", warehouse: "Main Warehouse" }, quantity: 5 },
      { _id: { product: "p1", warehouse: "Delhi Hub" }, quantity: 20 },
    ]);

    expect(merged.get("p1")).toEqual([
      { warehouse: "Main Warehouse", quantity: 30 },
      { warehouse: "Delhi Hub", quantity: 20 },
    ]);
  });

  it("normalizes before $group in GET /api/inventory/stock and preserves { stock, items, catalogItems }", async () => {
    mockAuth.mockResolvedValue({
      user: { id: "u-1", role: "inventory", tenantId: "tenant-inv" },
    });

    // 1st aggregate call: total stockMap; 2nd aggregate call: warehouse breakdown
    mockStockAggregate
      .mockResolvedValueOnce([{ _id: "prod-1", totalQuantity: 45 }])
      .mockResolvedValueOnce([
        { _id: { product: "prod-1", warehouse: "" }, quantity: 25 },
        { _id: { product: "prod-1", warehouse: null }, quantity: 10 },
        { _id: { product: "prod-1", warehouse: "Main Warehouse" }, quantity: 10 },
      ]);

    mockInventoryItemFind.mockReturnValue({
      lean: vi.fn().mockResolvedValue([
        { _id: "inv-1", itemCode: "SKU-001", category: "Frames", warehouse: "" },
      ]),
    });

    mockProductFind.mockReturnValue({
      lean: vi.fn().mockResolvedValue([
        {
          _id: "prod-1",
          header: { name: "Titanium Frame" },
          tab_general_information: { type: "storable", default_code: "SKU-001", standard_price: 500 },
        },
        {
          _id: "prod-svc",
          header: { name: "Eye Exam" },
          tab_general_information: { type: "service", default_code: "SVC-001", standard_price: 300 },
        },
      ]),
    });

    const { GET } = await import("@/app/api/inventory/stock/route");
    const res = await GET(new Request("http://localhost/api/inventory/stock"));
    const body = await res.json();

    expect(res.status).toBe(200);
    // Pipeline normalizes warehouse before $group
    const breakdownPipeline = mockStockAggregate.mock.calls[1][0];
    expect(breakdownPipeline[1]).toEqual({
      $addFields: { normalizedWarehouse: NORMALIZED_WAREHOUSE_EXPR },
    });
    expect(breakdownPipeline[2].$group._id.warehouse).toBe("$normalizedWarehouse");

    // Existing { stock, items } contract preserved
    expect(body.stock).toEqual({ "prod-1": 45 });
    expect(body.items).toHaveLength(1);

    // Only one deduplicated Main Warehouse entry in catalogItems with preserved total quantity & value
    expect(body.catalogItems).toEqual([
      {
        _id: "prod-1:Main Warehouse",
        productId: "prod-1",
        itemCode: "SKU-001",
        name: "Titanium Frame",
        category: "Frames",
        quantity: 45,
        warehouse: "Main Warehouse",
        unitCost: 500,
        totalValue: 22500,
        hasStockRecords: true,
      },
    ]);
  });
});

