import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { assertLogisticsEnabled, LogisticsKernelError, recordShipmentTrackingEvent } from "@/lib/logistics/logisticsKernel";

/** LOG-03: POST /api/v2/logistics/shipments/[id]/tracking — Idempotent tracking webhook + transit calculation. */
export const POST = withApiRoute(
  { roles: ["admin", "inventory", "manufacturing", "manager", "sales"] },
  async (req: NextRequest, ctx, routeCtx) => {
    await connectDB();
    const { id } = await routeCtx.params;
    const body = await req.json().catch(() => ({}));
    if (!body?.status) {
      return NextResponse.json({ success: false, error: "MISSING_STATUS", message: "status is required." }, { status: 400 });
    }
    try {
      await assertLogisticsEnabled(ctx.tenantId);
      const res = await recordShipmentTrackingEvent({
        tenantId: ctx.tenantId,
        shipmentId: id,
        status: body.status,
        at: body.at,
        location: body.location,
        message: body.message,
        externalEventId: body.externalEventId,
      });
      return NextResponse.json({ success: true, ...res });
    } catch (err) {
      if (err instanceof LogisticsKernelError) {
        return NextResponse.json({ success: false, error: err.code, message: err.message }, { status: err.status });
      }
      throw err;
    }
  },
);

