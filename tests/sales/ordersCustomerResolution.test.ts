import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { mapRecentSaleOrder, resolveSaleOrderCustomerName } from "@/lib/sales/recentOrderDisplay";

const { mockAuth, mockCountDocuments, mockFind, mockLean, mockLimit, mockSkip, mockSort, mockPopulate } =
  vi.hoisted(() => {
    const mockLean = vi.fn();
    const mockLimit = vi.fn(() => ({ lean: mockLean }));
    const mockSkip = vi.fn(() => ({ limit: mockLimit }));
    const mockSort = vi.fn(() => ({ skip: mockSkip }));
    const mockPopulate = vi.fn(() => ({ sort: mockSort }));
    const mockFind = vi.fn(() => ({ populate: mockPopulate }));
    return {
      mockAuth: vi.fn(),
      mockCountDocuments: vi.fn(),
      mockFind,
      mockPopulate,
      mockSort,
      mockSkip,
      mockLimit,
      mockLean,
    };
  });

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/models/sales/Customer", () => ({ default: {} }));
vi.mock("@/models/sales/SaleOrder", () => ({
  default: {
    countDocuments: mockCountDocuments,
    find: mockFind,
  },
}));

describe("FIX 1 — Recent Enterprise Sales Orders customer & header resolution", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("populates header.partnerId in GET /api/sales/orders while preserving tenant scoping and pagination", async () => {
    mockAuth.mockResolvedValue({
      user: { id: "u-1", role: "sales", tenantId: "tenant-abc" },
    });
    const sampleItems = [
      {
        _id: "66f1234567890abcdef12345",
        header: {
          name: "SO-2026-0042",
          partnerId: {
            _id: "cust-1",
            header: { displayName: "Apex Optics Pvt Ltd", name: "Apex Optics" },
          },
        },
        totals: { amountTotal: 45000 },
        status: "sale",
        createdAt: "2026-11-20T10:00:00.000Z",
      },
    ];
    mockCountDocuments.mockResolvedValue(1);
    mockLean.mockResolvedValue(sampleItems);

    const { GET } = await import("@/app/api/sales/orders/route");
    const req = new NextRequest("http://localhost/api/sales/orders?page=1&limit=5");
    const res = await GET(req);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(mockFind).toHaveBeenCalledWith({ tenantId: "tenant-abc" });
    expect(mockPopulate).toHaveBeenCalledWith("header.partnerId", "header contact_details");
    expect(mockSort).toHaveBeenCalledWith({ createdAt: -1 });
    expect(mockSkip).toHaveBeenCalledWith(0);
    expect(mockLimit).toHaveBeenCalledWith(5);
    expect(body).toEqual({
      items: sampleItems,
      total: 1,
      page: 1,
      totalPages: 1,
    });
  });

  it("maps populated SaleOrder header.name and header.partnerId without inventing placeholder customer names", () => {
    const populatedOrder = {
      _id: "66f1234567890abcdef12345",
      header: {
        name: "SO-2026-0042",
        partnerId: {
          _id: "cust-1",
          header: { displayName: "Apex Optics Pvt Ltd", name: "Apex Optics" },
        },
      },
      totals: { amountTotal: 45000 },
      status: "approved",
      salesOrderStatus: "confirmed",
      createdAt: "2026-11-20T10:00:00.000Z",
    };

    const mapped = mapRecentSaleOrder(populatedOrder);
    expect(mapped.id).toBe("SO-2026-0042");
    expect(mapped.customer).toBe("Apex Optics Pvt Ltd");
    expect(mapped.amount).toBe(45000);
    expect(mapped.stage).toBe("Accepted");

    // Unpopulated ObjectId string or missing customer should NOT return "Customer"
    expect(resolveSaleOrderCustomerName({ header: { partnerId: "66f1234567890abcdef00001" } })).toBe("—");
    expect(
      mapRecentSaleOrder({
        _id: "66f1234567890abcdef99999",
        header: { name: "SO-2026-0099" },
        status: "invoiced",
      }),
    ).toMatchObject({
      id: "SO-2026-0099",
      customer: "—",
      stage: "Invoiced",
    });
  });
});

