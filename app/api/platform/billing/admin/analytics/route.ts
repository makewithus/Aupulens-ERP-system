import { NextRequest, NextResponse } from "next/server";
import { getAdminActorFromRequest } from "@/lib/platform/auth/adminSession";
import { requireCapability, AdminForbiddenError } from "@/lib/platform/auth/adminRbac";
import { ADMIN_CAPABILITY } from "@/lib/constants/statuses";
import { getPlatformFinancialMetrics } from "@/lib/platform/billing/analyticsService";
import { PLATFORM_PAYMENT_STATUS_VALUES } from "@/models/platform/PlatformPayment";
import {
  INVALID_PARAM,
  parseEnumParam,
  parseOptionalDateParam,
  parsePositiveInt,
} from "@/lib/platform/validation";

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
    const status = parseEnumParam(searchParams.get("status"), PLATFORM_PAYMENT_STATUS_VALUES);
    if (status === INVALID_PARAM) {
      return NextResponse.json({ success: false, message: "Invalid payment status filter." }, { status: 400 });
    }
    const gatewayReference = searchParams.get("gatewayReference") || undefined;
    const page = parsePositiveInt(searchParams.get("page"), 1, 1000);
    const limit = parsePositiveInt(searchParams.get("limit"), 20, 100);

    const startDate = parseOptionalDateParam(searchParams.get("startDate"));
    if (startDate === INVALID_PARAM) {
      return NextResponse.json({ success: false, message: "Invalid startDate filter." }, { status: 400 });
    }
    const endDate = parseOptionalDateParam(searchParams.get("endDate"));
    if (endDate === INVALID_PARAM) {
      return NextResponse.json({ success: false, message: "Invalid endDate filter." }, { status: 400 });
    }
    if (startDate && endDate && startDate > endDate) {
      return NextResponse.json(
        { success: false, message: "startDate must be on or before endDate." },
        { status: 400 },
      );
    }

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
