import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { getSaleOrderMargin, SalesEngineError } from "@/lib/sales/salesEngine";

/**
 * SAL-03: GET /api/v2/sales/orders/[id]/margin — Revenue vs COGS & Margin per line from posted entries.
 */
export const GET = withApiRoute<{ id: string }>(
  { roles: ["admin", "sales", "finance", "accountant", "auditor", "manager"], module: "sales" },
  async (_req: NextRequest, ctx, { params }) => {
    try {
      await connectDB();
      const { id } = await params;
      const margin = await getSaleOrderMargin(ctx.tenantId, id);
      return NextResponse.json({ success: true, ...margin });
    } catch (err) {
      if (err instanceof SalesEngineError) {
        return NextResponse.json(
          { success: false, code: err.code, error: err.message, details: err.details },
          { status: err.status },
        );
      }
      throw err;
    }
  },
);

