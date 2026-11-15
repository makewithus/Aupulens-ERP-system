/**
 * Phase 3 Batch 3.1 (A-03, A-04): analytics routes report only what the records support. Models and auth are mocked,
 * so this proves the routes' shaping of aggregation results, not the pipelines against a database.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({ auth: vi.fn(), saleAgg: vi.fn(), itemAgg: vi.fn(), orderAgg: vi.fn(), shipAgg: vi.fn() }));

vi.mock("@/auth", () => ({ auth: h.auth }));
vi.mock("@/lib/db", () => ({ default: async () => {} }));
vi.mock("@/models/sales/SaleOrder", () => ({ default: { aggregate: h.saleAgg } }));
vi.mock("@/models/inventory/InventoryItem", () => ({ default: { aggregate: h.itemAgg } }));
vi.mock("@/models/inventory/InventoryOrder", () => ({ default: { aggregate: h.orderAgg } }));
vi.mock("@/models/manufacturing/Shipment", () => ({ default: { aggregate: h.shipAgg } }));

import { GET as salesAnalytics } from "@/app/api/sales/analytics/route";
import { GET as inventoryAnalytics } from "@/app/api/inventory/analytics/route";
import { GET as manufacturingAnalytics } from "@/app/api/manufacturing/analytics/route";
import { businessDayStart, businessMonthKey, businessMonthStart } from "@/lib/accounting/reportDate";

const ym = (year: number, month: number) => ({ year, month });

beforeEach(() => {
  vi.clearAllMocks();
  h.auth.mockResolvedValue({ user: { id: "u", role: "admin", tenantId: "t1" } });
});

describe("sales analytics (A-03)", () => {
  // Call order in the route: orders by month, revenue by month, top products, daily.
  const mockAggregates = (orders: any[], revenue: any[], daily: any[] = []) => {
    h.saleAgg
      .mockResolvedValueOnce(orders)
      .mockResolvedValueOnce(revenue)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(daily);
  };

  it("aligns revenue to the order months, so a month with only drafts gets 0 instead of the next month's revenue", async () => {
    // Sep has only draft orders: it is in the orders series but not in the revenue series.
    mockAggregates(
      [{ _id: ym(2026, 9), count: 2 }, { _id: ym(2026, 10), count: 3 }, { _id: ym(2026, 11), count: 1 }],
      [{ _id: ym(2026, 10), amount: 5000.4 }, { _id: ym(2026, 11), amount: 700 }],
    );
    const body = await (await salesAnalytics()).json();
    expect(body.orders).toEqual([{ month: "Sep", period: "2026-09", count: 2 }, { month: "Oct", period: "2026-10", count: 3 }, { month: "Nov", period: "2026-11", count: 1 }]);
    expect(body.revenue).toEqual([{ month: "Sep", period: "2026-09", amount: 0 }, { month: "Oct", period: "2026-10", amount: 5000 }, { month: "Nov", period: "2026-11", amount: 700 }]);
    // Index pairing (what the admin analytics screen does) is now month-correct.
    body.orders.forEach((o: any, i: number) => expect(body.revenue[i].month).toBe(o.month));
  });

  it("keeps the same month name in different years apart", async () => {
    mockAggregates([{ _id: ym(2025, 11), count: 1 }, { _id: ym(2026, 11), count: 1 }], [{ _id: ym(2026, 11), amount: 900 }]);
    const body = await (await salesAnalytics()).json();
    expect(body.revenue).toEqual([{ month: "Nov", period: "2025-11", amount: 0 }, { month: "Nov", period: "2026-11", amount: 900 }]);
  });

  it("values daily orders like revenue: no draft/cancelled amounts, no 1 for a missing total", async () => {
    mockAggregates([], [], [{ _id: "2026-11-01", count: 2, value: 300 }]);
    const body = await (await salesAnalytics()).json();
    expect(body.dailyOrders).toEqual([{ date: "2026-11-01", count: 2, value: 300 }]);
    const dailyPipeline = h.saleAgg.mock.calls[3][0];
    const value = dailyPipeline[1].$group.value.$sum.$cond;
    expect(value[0]).toEqual({ $in: ["$status", ["cancelled", "draft"]] });
    expect(value[1]).toBe(0);
    expect(value[2]).toEqual({ $ifNull: ["$totals.amountTotal", 0] });
    for (const call of h.saleAgg.mock.calls) expect(call[0][0].$match.tenantId).toBe("t1");
  });

  it("groups months and days in IST from IST window starts (A-07)", async () => {
    mockAggregates([], [], []);
    await salesAnalytics();
    const [orders, revenue, , daily] = h.saleAgg.mock.calls.map((c) => c[0]);
    for (const p of [orders, revenue]) {
      expect(p[0].$match.createdAt.$gte).toEqual(businessMonthStart(6));
      expect(p[1].$group._id).toEqual({
        month: { $month: { date: "$createdAt", timezone: "Asia/Kolkata" } },
        year: { $year: { date: "$createdAt", timezone: "Asia/Kolkata" } },
      });
    }
    expect(daily[0].$match.createdAt.$gte).toEqual(businessDayStart(89));
    expect(daily[1].$group._id).toEqual({ $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: "Asia/Kolkata" } });
  });
});

describe("inventory analytics (A-04)", () => {
  it("returns today's stock as one point and never copies it into past months", async () => {
    h.itemAgg.mockResolvedValueOnce([{ level: 4200 }]).mockResolvedValueOnce([{ lowStock: [], reorder: [], expired: [] }]);
    h.orderAgg.mockResolvedValueOnce([]);
    const body = await (await inventoryAnalytics()).json();
    // A-07: the current month is the IST business month.
    const period = businessMonthKey(0);
    const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(period.slice(5, 7)) - 1];
    expect(body.stockLevels).toEqual([{ month, period, level: 4200 }]);
    // Movements are grouped by IST month from 00:00 IST on the 1st six months back.
    const pipeline = h.orderAgg.mock.calls[0][0];
    expect(pipeline[0].$match.createdAt.$gte).toEqual(businessMonthStart(6));
    expect(pipeline[1].$group._id.month).toEqual({ $month: { date: "$createdAt", timezone: "Asia/Kolkata" } });
  });
});

describe("manufacturing analytics (A-09)", () => {
  it("returns the fields the screens read: shipments with an IST period, no always-zero cost series", async () => {
    h.shipAgg
      .mockResolvedValueOnce([{ _id: ym(2025, 12), count: 2 }, { _id: ym(2026, 1), count: 5 }])
      .mockResolvedValueOnce([{ name: "In Transit", value: 3 }]);
    const res = await manufacturingAnalytics();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      shipments: [{ month: "Dec", period: "2025-12", count: 2 }, { month: "Jan", period: "2026-01", count: 5 }],
      status: [{ name: "In Transit", value: 3 }],
    });
    const [months, status] = h.shipAgg.mock.calls.map((c) => c[0]);
    for (const p of [months, status]) {
      expect(p[0].$match).toEqual({ tenantId: "t1", createdAt: { $gte: businessMonthStart(6) } });
    }
    expect(months[1].$group._id).toEqual({
      month: { $month: { date: "$createdAt", timezone: "Asia/Kolkata" } },
      year: { $year: { date: "$createdAt", timezone: "Asia/Kolkata" } },
    });
    // The stored status is "in-transit" (SHIPMENT_TRACKING_STATUS), not "in_transit".
    expect(status[2].$project.name.$switch.branches[0].case).toEqual({ $eq: ["$_id", "in-transit"] });
  });

  it("refuses a role outside admin/manufacturing", async () => {
    h.auth.mockResolvedValue({ user: { id: "u", role: "sales", tenantId: "t1" } });
    expect((await manufacturingAnalytics()).status).toBe(401);
    expect(h.shipAgg).not.toHaveBeenCalled();
  });
});
