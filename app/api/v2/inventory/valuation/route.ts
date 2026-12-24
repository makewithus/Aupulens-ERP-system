import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import Account from "@/models/finance/Account";
import LedgerBalance from "@/models/finance/LedgerBalance";
import Location from "@/models/inventory/Location";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import ValuationLayer from "@/models/inventory/ValuationLayer";
import Warehouse from "@/models/inventory/Warehouse";
import { itemLabels } from "@/lib/inventory/itemLabels";
import { withApiRoute } from "@/lib/platform/access/routeGuard";

/**
 * INV-03 / INV-05: GET /api/v2/inventory/valuation?asOf
 * Returns inventory valuation by item and warehouse as of a date, reconciled to the GL Inventory balance.
 */
export const GET = withApiRoute(
  { roles: ["admin", "inventory", "manager", "warehouse", "procurement", "sales", "finance", "accountant", "auditor"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const asOfRaw = (req.nextUrl ?? new URL(req.url)).searchParams.get("asOf")?.trim();
    const asOf = asOfRaw && !Number.isNaN(Date.parse(asOfRaw)) ? new Date(asOfRaw) : null;

    let rows: Array<{ itemId: string; warehouseId: string; qty: number; valueMinor: number }> = [];
    let valuationTotalMinor = 0;

    if (!asOf) {
      const agg = await ValuationLayer.aggregate<{
        _id: { itemId: unknown; warehouseId: unknown };
        qty: number;
        valueMinor: number;
      }>([
        { $match: { tenantId: ctx.tenantId, qtyRemaining: { $ne: 0 } } },
        {
          $group: {
            _id: { itemId: "$itemId", warehouseId: "$warehouseId" },
            qty: { $sum: "$qtyRemaining" },
            valueMinor: { $sum: "$valueRemainingMinor" },
          },
        },
      ]);
      rows = agg.map((r) => ({
        itemId: String(r._id.itemId),
        warehouseId: String(r._id.warehouseId),
        qty: Number(r.qty || 0),
        valueMinor: Math.round(Number(r.valueMinor || 0)),
      }));
      valuationTotalMinor = rows.reduce((s, r) => s + r.valueMinor, 0);
    } else {
      const [locations, moves] = await Promise.all([
        Location.find({ tenantId: ctx.tenantId }).select("_id kind warehouseId").lean<any[]>(),
        StockLedgerMove.find({ tenantId: ctx.tenantId, at: { $lte: asOf } }).sort({ at: 1, _id: 1 }).lean<any[]>(),
      ]);
      const locById = new Map(locations.map((l) => [String(l._id), l]));
      const byWhItem = new Map<string, { itemId: string; warehouseId: string; qty: number; valueMinor: number }>();

      for (const m of moves) {
        const fromLoc = locById.get(String(m.fromLocationId));
        const toLoc = locById.get(String(m.toLocationId));
        if (toLoc?.kind === "internal") {
          const k = `${String(m.itemId)}:${String(toLoc.warehouseId)}`;
          const cur = byWhItem.get(k) ?? { itemId: String(m.itemId), warehouseId: String(toLoc.warehouseId), qty: 0, valueMinor: 0 };
          cur.qty += Number(m.qty || 0);
          cur.valueMinor += Number(m.valueMinor || 0);
          byWhItem.set(k, cur);
        }
        if (fromLoc?.kind === "internal") {
          const k = `${String(m.itemId)}:${String(fromLoc.warehouseId)}`;
          const cur = byWhItem.get(k) ?? { itemId: String(m.itemId), warehouseId: String(fromLoc.warehouseId), qty: 0, valueMinor: 0 };
          cur.qty -= Number(m.qty || 0);
          cur.valueMinor -= Number(m.valueMinor || 0);
          byWhItem.set(k, cur);
        }
      }
      rows = [...byWhItem.values()].filter((r) => r.qty !== 0 || r.valueMinor !== 0);
      valuationTotalMinor = rows.reduce((s, r) => s + r.valueMinor, 0);
    }

    const invAccounts = await Account.find({
      tenantId: ctx.tenantId,
      $or: [{ controlRole: "INVENTORY" }, { accountClass: "inventory" }],
    })
      .select("_id")
      .lean<Array<{ _id: unknown }>>();
    const invIds = invAccounts.map((a) => a._id);
    let glTotalMinor = 0;
    if (invIds.length > 0) {
      const glAgg = await LedgerBalance.aggregate<{ net: number }>([
        { $match: { tenantId: ctx.tenantId, accountId: { $in: invIds } } },
        { $group: { _id: null, net: { $sum: "$netMinor" } } },
      ]);
      glTotalMinor = Math.round(Number(glAgg[0]?.net ?? 0));
    }

    const [items, warehouses] = await Promise.all([
      itemLabels(ctx.tenantId, rows.map((r) => r.itemId)),
      Warehouse.find({ tenantId: ctx.tenantId }).select("name").lean<any[]>(),
    ]);
    const warehouseName = new Map(warehouses.map((w) => [String(w._id), String(w.name)]));

    return NextResponse.json({
      success: true,
      asOf: (asOf ?? new Date()).toISOString(),
      rows: rows.map((r) => ({ ...r, itemName: items.get(r.itemId) ?? null, warehouseName: warehouseName.get(r.warehouseId) ?? null })),
      valuationTotalMinor,
      glTotalMinor,
      diffMinor: glTotalMinor - valuationTotalMinor,
      tiesOut: glTotalMinor === valuationTotalMinor,
    });
  },
);

