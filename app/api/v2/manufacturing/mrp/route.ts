import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import {
  computeWorkCentreOee,
  runMrpPlanner,
  runProductionPlannerForTenant,
  runShopfloorAssistantForTenant,
} from "@/lib/manufacturing/mrpAndAgents";

/** MFG-06/07: GET /api/v2/manufacturing/mrp?horizonDays=30&oee=1 */
export const GET = withApiRoute(
  { roles: ["admin", "manufacturing", "inventory", "manager", "accountant"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const sp = (req.nextUrl ?? new URL(req.url)).searchParams;
    const horizonDays = sp.get("horizonDays") ? Math.max(1, Number(sp.get("horizonDays"))) : 30;
    const mrp = await runMrpPlanner({ tenantId: ctx.tenantId, horizonDays });
    const oee = sp.get("oee") === "1" ? await computeWorkCentreOee({ tenantId: ctx.tenantId }) : undefined;
    return NextResponse.json({ success: true, mrp, ...(oee ? { oee } : {}) });
  },
);

/** MFG-07: POST /api/v2/manufacturing/mrp — run production-planner + shopfloor-assistant sweep. */
export const POST = withApiRoute(
  { roles: ["admin", "inventory", "manager"] },
  async (_req: NextRequest, ctx) => {
    await connectDB();
    const [planner, shopfloor] = await Promise.all([
      runProductionPlannerForTenant(ctx.tenantId, ctx.userId),
      runShopfloorAssistantForTenant(ctx.tenantId),
    ]);
    return NextResponse.json({ success: true, planner, shopfloor });
  },
);

