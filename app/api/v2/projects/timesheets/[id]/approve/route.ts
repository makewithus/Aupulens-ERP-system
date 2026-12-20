import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { approveAndPostTimesheet, assertProjectsEnabled, ProjectsKernelError } from "@/lib/projects/projectsKernel";

/** PRJ-02/03: POST /api/v2/projects/timesheets/[id]/approve — Approve & post PRJ labour journal. */
export const POST = withApiRoute(
  { roles: ["master-admin", "admin", "manager", "accountant"] },
  async (req: NextRequest, ctx, routeCtx) => {
    await connectDB();
    const { id } = await routeCtx.params;
    const body = await req.json().catch(() => ({}));
    try {
      await assertProjectsEnabled(ctx.tenantId);
      const res = await approveAndPostTimesheet({
        tenantId: ctx.tenantId,
        timesheetId: id,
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

