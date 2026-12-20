import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { assertProjectsEnabled, getProjectPortfolio, ProjectsKernelError } from "@/lib/projects/projectsKernel";

/** PRJ-06/08: GET /api/v2/projects/portfolio — Real computed margins, burn, unbilled revenue & contract losses. */
export const GET = withApiRoute(
  { roles: ["admin", "project", "manager", "accountant", "auditor"] },
  async (_req: NextRequest, ctx) => {
    await connectDB();
    try {
      await assertProjectsEnabled(ctx.tenantId);
    } catch (err) {
      if (err instanceof ProjectsKernelError) return NextResponse.json({ success: false, error: err.code, message: err.message }, { status: err.status });
      throw err;
    }
    const portfolio = await getProjectPortfolio(ctx.tenantId);
    return NextResponse.json({ success: true, portfolio });
  },
);

