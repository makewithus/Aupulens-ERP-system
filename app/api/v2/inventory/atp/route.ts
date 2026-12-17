import mongoose from "mongoose";
import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { getItemAtp } from "@/lib/inventory/locations";
import { withApiRoute } from "@/lib/platform/access/routeGuard";

/**
 * INV-06: GET /api/v2/inventory/atp?itemId&warehouseId&date
 */
export const GET = withApiRoute(
  { roles: ["admin", "inventory", "manager", "warehouse", "procurement", "sales", "finance", "accountant", "auditor"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const sp = (req.nextUrl ?? new URL(req.url)).searchParams;
    const itemId = sp.get("itemId")?.trim();
    if (!itemId || !mongoose.isValidObjectId(itemId)) {
      return NextResponse.json({ error: "Valid itemId is required", code: "VALIDATION_ERROR" }, { status: 422 });
    }
    const warehouseId = sp.get("warehouseId")?.trim() || undefined;
    const dateRaw = sp.get("date")?.trim();
    const asOfDate = dateRaw && !Number.isNaN(Date.parse(dateRaw)) ? new Date(dateRaw) : new Date();

    const summary = await getItemAtp(ctx.tenantId, { itemId, warehouseId, asOfDate });
    return NextResponse.json({ success: true, ...summary });
  },
);

