import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { CrmKernelError, getParty360View } from "@/lib/crm/crmKernel";

/** CRM-01: GET /api/v2/parties/[id]/360 — Single unified customer view across CRM, Sales, Inventory & Projects. */
export const GET = withApiRoute(
  { roles: ["admin", "sales", "crm", "manager", "accountant", "support", "auditor"] },
  async (_req: NextRequest, ctx, routeCtx) => {
    await connectDB();
    const { id } = await routeCtx.params;
    try {
      const data = await getParty360View(ctx.tenantId, id);
      return NextResponse.json({ success: true, data });
    } catch (err) {
      if (err instanceof CrmKernelError) {
        return NextResponse.json({ success: false, error: err.code, message: err.message }, { status: err.status });
      }
      throw err;
    }
  },
);

