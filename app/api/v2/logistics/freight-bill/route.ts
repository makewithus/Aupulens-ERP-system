import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { assertLogisticsEnabled, LogisticsKernelError, recordLogisticsFreightBill } from "@/lib/logistics/logisticsKernel";

/** LOG-05: POST /api/v2/logistics/freight-bill — Post carrier freight bill via LOG rule + optional inventory landed cost tie. */
export const POST = withApiRoute(
  { roles: ["admin", "accountant", "manager", "inventory"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const body = await req.json().catch(() => ({}));
    if (!body?.shipmentId || !body?.freightMinor) {
      return NextResponse.json(
        { success: false, error: "MISSING_FIELDS", message: "shipmentId and freightMinor are required." },
        { status: 400 },
      );
    }
    try {
      await assertLogisticsEnabled(ctx.tenantId);
      const res = await recordLogisticsFreightBill({
        tenantId: ctx.tenantId,
        shipmentId: String(body.shipmentId),
        freightMinor: Number(body.freightMinor),
        gstMinor: Number(body.gstMinor ?? 0),
        billRef: body.billRef,
        expenseScope: body.expenseScope,
        date: body.date,
        actor: { kind: "user", id: ctx.userId, name: ctx.userName ?? undefined, role: ctx.role },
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

