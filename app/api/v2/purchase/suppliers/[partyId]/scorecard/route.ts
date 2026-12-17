import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { getSupplierScorecard } from "@/lib/purchase/scorecard";
import { withApiRoute } from "@/lib/platform/access/routeGuard";

/**
 * PRC-06: GET /api/v2/purchase/suppliers/[partyId]/scorecard — Supplier 360.
 */
export const GET = withApiRoute<{ partyId: string }>(
  { roles: ["admin", "procurement", "buyer", "finance", "accountant", "auditor", "manager"] },
  async (_req: NextRequest, ctx, { params }) => {
    await connectDB();
    const { partyId } = await params;
    try {
      const scorecard = await getSupplierScorecard(ctx.tenantId, partyId);
      return NextResponse.json({ success: true, scorecard });
    } catch (err) {
      if (err instanceof Error && err.message.includes("Invalid supplier")) {
        return NextResponse.json({ success: false, error: err.message }, { status: 422 });
      }
      throw err;
    }
  },
);
