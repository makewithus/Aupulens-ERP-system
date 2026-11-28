import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const {
  mockAuth,
  mockSaleOrderCount,
  mockSaleOrderAggregate,
  mockSaleOrderFind,
  mockQuoteCount,
  mockQuoteFind,
  mockInvoiceAggregate,
  mockInvoiceFind,
  mockDCCount,
  mockQuoteAggregate,
} = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockSaleOrderCount: vi.fn(),
  mockSaleOrderAggregate: vi.fn(),
  mockSaleOrderFind: vi.fn(),
  mockQuoteCount: vi.fn(),
  mockQuoteFind: vi.fn(),
  mockInvoiceAggregate: vi.fn(),
  mockInvoiceFind: vi.fn(),
  mockDCCount: vi.fn(),
  mockQuoteAggregate: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/models/sales/SaleOrder", () => ({
  default: {
    countDocuments: mockSaleOrderCount,
    aggregate: mockSaleOrderAggregate,
    find: mockSaleOrderFind,
  },
}));
vi.mock("@/models/sales/SalesQuotation", () => ({
  default: {
    countDocuments: mockQuoteCount,
    aggregate: mockQuoteAggregate,
    find: mockQuoteFind,
  },
}));
vi.mock("@/models/sales/SalesInvoice", () => ({
  SalesInvoice: {
    aggregate: mockInvoiceAggregate,
    find: mockInvoiceFind,
  },
}));
vi.mock("@/models/sales/DeliveryChallan", () => ({
  default: { countDocuments: mockDCCount },
}));

describe("Sales summary AOV & visualization status separation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue({ user: { id: "u-1", role: "sales", tenantId: "tenant-s" } });
  });

  it("computes averageOrderValue and trends.aov from SaleOrder totals without breaking existing fields", async () => {
    mockSaleOrderCount.mockResolvedValueOnce(4).mockResolvedValueOnce(2); // current 4 orders (+100%), prev 2 orders
    mockQuoteCount.mockResolvedValueOnce(10).mockResolvedValueOnce(10);
    mockInvoiceAggregate.mockResolvedValueOnce([{ total: 0 }]).mockResolvedValueOnce([{ total: 0 }]);
    mockDCCount.mockResolvedValueOnce(1);
    mockQuoteAggregate.mockResolvedValueOnce([{ total: 85000 }]);
    mockSaleOrderAggregate.mockResolvedValueOnce([{ avg: 15000 }]).mockResolvedValueOnce([{ avg: 10000 }]); // +50% AOV vs +100% orders

    const { GET } = await import("@/app/api/sales/summary/route");
    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({
      totalOrders: 4,
      totalQuotations: 10,
      totalRevenue: 0,
      openPipelineValue: 85000,
      averageOrderValue: 15000,
      deliveriesPending: 1,
      trends: {
        revenue: 0,
        orders: 100,
        quotations: 0,
        aov: 50,
      },
    });
  });

  it("returns zero AOV and zero AOV trend safely when empty", async () => {
    mockSaleOrderCount.mockResolvedValue(0);
    mockQuoteCount.mockResolvedValue(0);
    mockInvoiceAggregate.mockResolvedValue([]);
    mockDCCount.mockResolvedValue(0);
    mockQuoteAggregate.mockResolvedValue([]);
    mockSaleOrderAggregate.mockResolvedValue([]);

    const { GET } = await import("@/app/api/sales/summary/route");
    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.averageOrderValue).toBe(0);
    expect(body.trends.aov).toBe(0);
  });

  it("separates Order and Quote statuses in /api/sales/visualization?type=status_breakdown without draft collision", async () => {
    mockSaleOrderFind.mockReturnValue({
      lean: vi.fn().mockResolvedValue([
        { salesOrderStatus: "draft", status: "draft" },
        { salesOrderStatus: "confirmed", status: "draft" },
      ]),
    });
    mockQuoteFind.mockReturnValue({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([
          { status: "draft" },
          { status: "sent" },
        ]),
      }),
    });
    mockInvoiceFind.mockReturnValue({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([]),
      }),
    });

    const { GET } = await import("@/app/api/sales/visualization/route");
    const req = new NextRequest("http://localhost/api/sales/visualization?type=status_breakdown&dateRange=365");
    const res = await GET(req);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.orderStatuses).toEqual([
      { name: "draft", value: 1 },
      { name: "confirmed", value: 1 },
    ]);
    expect(body.quotationStatuses).toEqual([
      { name: "draft", value: 1 },
      { name: "sent", value: 1 },
    ]);
    expect(body.data).toEqual([
      { name: "Order · draft", value: 1 },
      { name: "Order · confirmed", value: 1 },
      { name: "Quote · draft", value: 1 },
      { name: "Quote · sent", value: 1 },
    ]);
  });
});

