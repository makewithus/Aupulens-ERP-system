import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { getPayrollReviewConsole, PayrollEngineError } from "@/lib/hr/payrollEngine";

/** HR-05: GET /api/v2/hr/payroll-runs/[id]/payslips?varianceOver=0.1 — review console comparison vs prior run. */
export const GET = withApiRoute(
  { roles: ["admin", "accountant", "auditor", "hr", "finance", "manager"] },
  async (req: NextRequest, ctx, routeCtx) => {
    await connectDB();
    const { id } = await (routeCtx as { params: Promise<{ id: string }> }).params;
    const sp = (req.nextUrl ?? new URL(req.url)).searchParams;
    const rawVar = sp.get("varianceOver");
    const varianceOver = rawVar !== null && Number.isFinite(Number(rawVar)) ? Math.max(0, Number(rawVar)) : 0.1;

    try {
      const consoleData = await getPayrollReviewConsole(ctx.tenantId, id, varianceOver);
      return NextResponse.json({ success: true, ...consoleData });
    } catch (err: any) {
      if (err instanceof PayrollEngineError) {
        return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
      }
      throw err;
    }
  },
);

