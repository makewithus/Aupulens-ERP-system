import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { getProjectPortfolio } from "@/lib/projects/projectsKernel";

/** PRJ-06/08: GET /api/v2/projects/portfolio — Real computed margins, burn, unbilled revenue & contract losses. */
export const GET = withApiRoute(
  { roles: ["admin", "project", "manager", "accountant", "auditor"] },
  async (_req: NextRequest, ctx) => {
    await connectDB();
    const portfolio = await getProjectPortfolio(ctx.tenantId);
    return NextResponse.json({ success: true, portfolio });
  },
);

