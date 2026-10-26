import { NextRequest, NextResponse } from "next/server";
import { getAdminActorFromRequest } from "@/lib/platform/auth/adminSession";
import { requireCapability, AdminForbiddenError } from "@/lib/platform/auth/adminRbac";
import { ADMIN_CAPABILITY } from "@/lib/constants/statuses";
import { getPlatformFinancialMetrics } from "@/lib/platform/billing/analyticsService";

export async function GET(req: NextRequest) {
  try {
    const actor = await getAdminActorFromRequest(req);
    if (!actor) {
      return NextResponse.json({ success: false, message: "Not authenticated as platform admin." }, { status: 401 });
    }

    try {
      await requireCapability(actor, ADMIN_CAPABILITY.VIEW_BILLING);
    } catch (err) {
      if (err instanceof AdminForbiddenError) {
        return NextResponse.json({ success: false, message: err.message }, { status: 403 });
      }
      throw err;
    }

    const { searchParams } = new URL(req.url);
    const tenantId = searchParams.get("tenantId") || undefined;
    const status = searchParams.get("status") || undefined;
    const gatewayReference = searchParams.get("gatewayReference") || undefined;
    const page = parseInt(searchParams.get("page") || "1", 10);
    const limit = parseInt(searchParams.get("limit") || "20", 10);

    const startDateStr = searchParams.get("startDate");
    const endDateStr = searchParams.get("endDate");
    const startDate = startDateStr ? new Date(startDateStr) : undefined;
    const endDate = endDateStr ? new Date(endDateStr) : undefined;

    const metrics = await getPlatformFinancialMetrics({
      tenantId,
      status,
      gatewayReference,
      startDate,
      endDate,
      page,
      limit,
    });

    return NextResponse.json({
      success: true,
      data: metrics,
    });
  } catch (err: unknown) {
    console.error("Platform financial analytics error:", err);
    return NextResponse.json(
      { success: false, message: (err as Error).message || "Internal server error" },
      { status: 500 },
    );
  }
}
