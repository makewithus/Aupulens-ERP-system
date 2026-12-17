import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { getMsmeDuesReport } from "@/lib/purchase/scorecard";
import { withApiRoute } from "@/lib/platform/access/routeGuard";

/**
 * PRC-06 / PRC-14: GET /api/v2/purchase/msme-dues — Bills to MSME vendors & s.43B(h) schedule.
 */
export const GET = withApiRoute(
  { roles: ["admin", "procurement", "buyer", "finance", "accountant", "auditor", "manager"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const sp = (req.nextUrl ?? new URL(req.url)).searchParams;
    const withinRaw = sp.get("withinDays");
    const asOfRaw = sp.get("asOf");
    const report = await getMsmeDuesReport(ctx.tenantId, {
      ...(asOfRaw && !Number.isNaN(Date.parse(asOfRaw)) ? { asOf: new Date(asOfRaw) } : {}),
      ...(withinRaw && Number.isFinite(Number(withinRaw)) ? { withinDays: Number(withinRaw) } : {}),
    });
    return NextResponse.json({ success: true, report });
  },
);

