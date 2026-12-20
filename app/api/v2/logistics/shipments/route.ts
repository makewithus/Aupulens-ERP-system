import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import LogisticsShipment from "@/models/logistics/LogisticsShipment";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { assertLogisticsEnabled, createLogisticsShipment, LogisticsKernelError } from "@/lib/logistics/logisticsKernel";

/** LOG-02: GET /api/v2/logistics/shipments */
export const GET = withApiRoute(
  { roles: ["admin", "inventory", "manufacturing", "manager", "accountant", "auditor"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    try {
      await assertLogisticsEnabled(ctx.tenantId);
    } catch (err) {
      if (err instanceof LogisticsKernelError) return NextResponse.json({ success: false, error: err.code, message: err.message }, { status: err.status });
      throw err;
    }
    const sp = (req.nextUrl ?? new URL(req.url)).searchParams;
    const state = sp.get("state");
    const query: Record<string, unknown> = { tenantId: ctx.tenantId };
    if (state) query.state = state;
    const items = await LogisticsShipment.find(query).sort({ createdAt: -1 }).limit(100).lean();
    return NextResponse.json({ success: true, items });
  },
);

/** LOG-02: POST /api/v2/logistics/shipments */
export const POST = withApiRoute(
  { roles: ["admin", "inventory", "manufacturing", "manager"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    try {
      await assertLogisticsEnabled(ctx.tenantId);
    } catch (err) {
      if (err instanceof LogisticsKernelError) return NextResponse.json({ success: false, error: err.code, message: err.message }, { status: err.status });
      throw err;
    }
    const body = await req.json().catch(() => ({}));
    if (!body?.origin || !body?.destination) {
      return NextResponse.json(
        { success: false, error: "MISSING_FIELDS", message: "origin and destination are required." },
        { status: 400 },
      );
    }
    try {
      const shipment = await createLogisticsShipment({
        tenantId: ctx.tenantId,
        shipmentNumber: body.shipmentNumber,
        mode: body.mode,
        direction: body.direction,
        carrierPartyId: body.carrierPartyId,
        carrierName: body.carrierName,
        customerPartyId: body.customerPartyId,
        transferId: body.transferId,
        poId: body.poId,
        soId: body.soId,
        origin: String(body.origin),
        destination: String(body.destination),
        awbNumber: body.awbNumber,
        ewayBillNo: body.ewayBillNo,
        ewayBillValidTo: body.ewayBillValidTo,
        goodsValueMinor: body.goodsValueMinor,
        hsCodes: Array.isArray(body.hsCodes) ? body.hsCodes : [],
        estimatedDelivery: body.estimatedDelivery,
        actor: { kind: "user", id: ctx.userId, name: ctx.userName ?? undefined, role: ctx.role },
      });
      return NextResponse.json({ success: true, shipment }, { status: 201 });
    } catch (err) {
      if (err instanceof LogisticsKernelError) {
        return NextResponse.json({ success: false, error: err.code, message: err.message }, { status: err.status });
      }
      throw err;
    }
  },
);

