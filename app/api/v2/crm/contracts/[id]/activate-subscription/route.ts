import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { CrmKernelError, convertContractToSubscription } from "@/lib/crm/crmKernel";

/** CRM-06: POST /api/v2/crm/contracts/[id]/activate-subscription — Activate contract into recurring Sales Subscription. */
export const POST = withApiRoute(
  { roles: ["admin", "sales", "crm", "manager", "accountant"] },
  async (_req: NextRequest, ctx, routeCtx) => {
    await connectDB();
    const { id } = await routeCtx.params;
    try {
      const res = await convertContractToSubscription({
        tenantId: ctx.tenantId,
        contractId: id,
        actor: { kind: "user", id: ctx.userId, name: ctx.userName ?? undefined, role: ctx.role },
      });
      return NextResponse.json({ success: true, ...res });
    } catch (err) {
      if (err instanceof CrmKernelError) {
        return NextResponse.json({ success: false, error: err.code, message: err.message }, { status: err.status });
      }
      throw err;
    }
  },
);

