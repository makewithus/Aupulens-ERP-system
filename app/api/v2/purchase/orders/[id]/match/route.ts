import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { getPoMatchSnapshot, ProcurementMatchError } from "@/lib/purchase/threeWayMatch";
import { withApiRoute } from "@/lib/platform/access/routeGuard";

/**
 * PRC-03: GET /api/v2/purchase/orders/[id]/match — Line-level ordered, received, billed, and matched status.
 */
export const GET = withApiRoute<{ id: string }>(
  { roles: ["admin", "procurement", "buyer", "inventory", "warehouse", "finance", "accountant", "auditor", "manager"] },
  async (_req: NextRequest, ctx, { params }) => {
    try {
      await connectDB();
      const { id } = await params;
      const snapshot = await getPoMatchSnapshot(ctx.tenantId, id);
      return NextResponse.json({ success: true, match: snapshot });
    } catch (err) {
      if (err instanceof ProcurementMatchError) {
        return NextResponse.json({ success: false, code: err.code, error: err.message, details: err.details }, { status: err.status });
      }
      throw err;
    }
  },
);

