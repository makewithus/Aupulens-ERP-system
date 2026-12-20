import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { assertProjectsEnabled, billProjectMilestone, ProjectsKernelError } from "@/lib/projects/projectsKernel";

/** PRJ-04: POST /api/v2/projects/milestones/[id]/bill — Raise SalesInvoice + SAL journal with project dim. */
export const POST = withApiRoute(
  { roles: ["admin", "project", "sales", "manager", "accountant"] },
  async (req: NextRequest, ctx, routeCtx) => {
    await connectDB();
    const { id } = await routeCtx.params;
    const body = await req.json().catch(() => ({}));
    try {
      await assertProjectsEnabled(ctx.tenantId);
      const res = await billProjectMilestone({
        tenantId: ctx.tenantId,
        milestoneId: id,
        date: body?.date,
        actor: { kind: "user", id: ctx.userId, name: ctx.userName ?? undefined, role: ctx.role },
      });
      return NextResponse.json({ success: true, ...res });
    } catch (err) {
      if (err instanceof ProjectsKernelError) {
        return NextResponse.json({ success: false, error: err.code, message: err.message }, { status: err.status });
      }
      throw err;
    }
  },
);

