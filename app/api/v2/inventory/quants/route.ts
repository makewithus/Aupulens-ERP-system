import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import Location from "@/models/inventory/Location";
import { ensureDefaultLocations, getQuantSummary } from "@/lib/inventory/locations";
import { isKernelModuleEnabled } from "@/lib/platform/featureFlags";
import { withApiRoute } from "@/lib/platform/access/routeGuard";

/**
 * INV-02 / INV-08: GET /api/v2/inventory/quants?itemId&warehouseId&lotId
 */
export const GET = withApiRoute(
  { roles: ["admin", "inventory", "manager", "warehouse", "procurement", "sales", "finance", "accountant", "auditor"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const sp = (req.nextUrl ?? new URL(req.url)).searchParams;
    const itemId = sp.get("itemId")?.trim() || undefined;
    const warehouseId = sp.get("warehouseId")?.trim() || undefined;
    const lotId = sp.get("lotId")?.trim() || undefined;

    const [quants, kernelEnabled, locations] = await Promise.all([
      getQuantSummary(ctx.tenantId, { itemId, warehouseId, lotId }),
      isKernelModuleEnabled(ctx.tenantId, "inventory"),
      sp.get("includeLocations") === "1"
        ? ensureDefaultLocations(ctx.tenantId, warehouseId, ctx.userId).then((r) => r.locations)
        : Location.find({ tenantId: ctx.tenantId }).sort({ sequence: 1, code: 1 }).lean(),
    ]);

    return NextResponse.json({
      success: true,
      kernelEnabled,
      quants,
      locations,
    });
  },
);

