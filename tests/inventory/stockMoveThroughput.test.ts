import { describe, it, expect } from "vitest";
import { buildStockMoveThroughput } from "@/lib/inventory/stockMoveThroughput";

describe("buildStockMoveThroughput", () => {
  const moves = [
    {
      moveStatus: "done",
      moveType: "incoming",
      effectiveDate: "2026-11-10T10:00:00Z",
      sourceLocation: { warehouseName: "Vendor Dock" },
      destinationLocation: { warehouseName: "Mumbai Hub" },
      lines: [{ demand: 20, done: 18 }],
    },
    {
      moveStatus: "move_executed",
      moveType: "outgoing",
      scheduledDate: "2026-11-10T12:00:00Z",
      sourceLocation: { warehouseId: { name: "Mumbai Hub" } },
      destinationLocation: { warehouseName: "Customer" },
      lines: [{ demand: 10, done: 10 }],
    },
    {
      moveStatus: "accounting_created",
      moveType: "internal",
      effectiveDate: "2026-11-10T14:00:00Z",
      sourceLocation: { warehouseName: "Delhi Ctr" },
      destinationLocation: { warehouseName: "Pune Depot" },
      lines: [{ demand: 15, done: 0 }],
    },
    {
      moveStatus: "requested",
      moveType: "incoming",
      scheduledDate: "2026-11-10T16:00:00Z",
      destinationLocation: { warehouseName: "Mumbai Hub" },
      lines: [{ demand: 500, done: 0 }],
    },
    {
      moveStatus: "cancelled",
      moveType: "outgoing",
      scheduledDate: "2026-11-10T17:00:00Z",
      sourceLocation: { warehouseName: "Mumbai Hub" },
      lines: [{ demand: 300, done: 0 }],
    },
  ];

  it("includes only executed moves and separates moveType series", () => {
    const res = buildStockMoveThroughput(moves, "all");
    expect(res).toHaveLength(1);
    expect(res[0]).toEqual({
      date: "2026-11-10",
      incoming: 18,
      outgoing: 10,
      internal: 15,
      adjustment: 0,
      total: 43,
    });
  });

  it("filters accurately by selectedWarehouse", () => {
    const mumbai = buildStockMoveThroughput(moves, "Mumbai Hub");
    expect(mumbai).toEqual([
      {
        date: "2026-11-10",
        incoming: 18,
        outgoing: 10,
        internal: 0,
        adjustment: 0,
        total: 28,
      },
    ]);

    const pune = buildStockMoveThroughput(moves, "Pune Depot");
    expect(pune).toEqual([
      {
        date: "2026-11-10",
        incoming: 0,
        outgoing: 0,
        internal: 15,
        adjustment: 0,
        total: 15,
      },
    ]);
  });
});

