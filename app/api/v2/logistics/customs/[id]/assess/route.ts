import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { assertLogisticsEnabled, assessCustomsEntry, LogisticsKernelError, payCustomsEntry } from "@/lib/logistics/logisticsKernel";

/** LOG-05: POST /api/v2/logistics/customs/[id]/assess — Assess duty (LOG GL) or pay duty challan. */
export const POST = withApiRoute(
  { roles: ["admin", "accountant", "manager", "inventory"] },
  async (req: NextRequest, ctx, routeCtx) => {
    await connectDB();
    const { id } = await routeCtx.params;
    const body = await req.json().catch(() => ({}));
    const actor = { kind: "user" as const, id: ctx.userId, name: ctx.userName ?? undefined, role: ctx.role };
    try {
      await assertLogisticsEnabled(ctx.tenantId);
      const result =
        body?.action === "pay"
          ? await payCustomsEntry({ tenantId: ctx.tenantId, customsEntryId: id, actor, date: body.date })
          : await assessCustomsEntry({ tenantId: ctx.tenantId, customsEntryId: id, actor, date: body.date });
      return NextResponse.json({ success: true, ...result });
    } catch (err) {
      if (err instanceof LogisticsKernelError) {
        return NextResponse.json({ success: false, error: err.code, message: err.message }, { status: err.status });
      }
      throw err;
    }
  },
);

