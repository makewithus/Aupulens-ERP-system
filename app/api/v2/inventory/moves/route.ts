import mongoose from "mongoose";
import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import Location from "@/models/inventory/Location";
import StockLedgerMove from "@/models/inventory/StockLedgerMove";
import { withApiRoute } from "@/lib/platform/access/routeGuard";

/**
 * INV-02: GET /api/v2/inventory/moves?itemId&warehouseId&from&to&cursor&limit
 * Returns append-only `stock_moves` with signed running quantity & value per item.
 */
export const GET = withApiRoute(
  { roles: ["admin", "inventory", "manager", "warehouse", "procurement", "sales", "finance", "accountant", "auditor"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const sp = (req.nextUrl ?? new URL(req.url)).searchParams;
    const itemId = sp.get("itemId")?.trim();
    const warehouseId = sp.get("warehouseId")?.trim();
    const from = sp.get("from")?.trim();
    const to = sp.get("to")?.trim();
    const cursor = sp.get("cursor")?.trim();
    const limit = Math.min(Math.max(Number(sp.get("limit") ?? 50) || 50, 1), 200);

    const filter: Record<string, unknown> = { tenantId: ctx.tenantId };
    if (itemId && mongoose.isValidObjectId(itemId)) filter.itemId = new mongoose.Types.ObjectId(itemId);
    if (warehouseId && mongoose.isValidObjectId(warehouseId)) filter.warehouseId = new mongoose.Types.ObjectId(warehouseId);
    if (from || to) {
      const range: Record<string, Date> = {};
      if (from && !Number.isNaN(Date.parse(from))) range.$gte = new Date(from);
      if (to && !Number.isNaN(Date.parse(to))) range.$lte = new Date(to);
      if (Object.keys(range).length) filter.at = range;
    }

    const locations = await Location.find({ tenantId: ctx.tenantId }).select("_id kind code name warehouseId").lean<any[]>();
    const locById = new Map(locations.map((l) => [String(l._id), l]));

    // Compute chronological running balance per item so ledger lines show exact running qty/value
    const chronological = await StockLedgerMove.find(filter)
      .sort({ at: 1, _id: 1 })
      .lean<any[]>();

    const runningByItem = new Map<string, { qty: number; valueMinor: number }>();
    const enriched = chronological.map((m) => {
      const fromLoc = locById.get(String(m.fromLocationId));
      const toLoc = locById.get(String(m.toLocationId));
      const fromInt = fromLoc?.kind === "internal";
      const toInt = toLoc?.kind === "internal";
      const sign = !fromInt && toInt ? 1 : fromInt && !toInt ? -1 : 0;
      const key = String(m.itemId);
      const cur = runningByItem.get(key) ?? { qty: 0, valueMinor: 0 };
      if (sign !== 0) {
        cur.qty = Number((cur.qty + sign * Number(m.qty || 0)).toFixed(6));
        cur.valueMinor += sign * Number(m.valueMinor || 0);
        runningByItem.set(key, cur);
      }
      return {
        ...m,
        direction: sign > 0 ? "in" : sign < 0 ? "out" : "internal",
        fromLocationCode: fromLoc?.code,
        toLocationCode: toLoc?.code,
        runningQty: cur.qty,
        runningValueMinor: cur.valueMinor,
      };
    });

    const orderedDesc = enriched.reverse();
    let startIdx = 0;
    if (cursor) {
      const idx = orderedDesc.findIndex((m) => String(m._id) === cursor);
      if (idx >= 0) startIdx = idx + 1;
    }
    const items = orderedDesc.slice(startIdx, startIdx + limit);
    const nextCursor = startIdx + limit < orderedDesc.length ? String(items[items.length - 1]?._id) : null;

    return NextResponse.json({
      success: true,
      items,
      nextCursor,
      total: orderedDesc.length,
    });
  },
);

