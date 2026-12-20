import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { assertProjectsEnabled, closeProjectAccounting, ProjectsKernelError, runProjectRevenueRecognition } from "@/lib/projects/projectsKernel";

/** PRJ-05/09: POST /api/v2/projects/recognise — Cost-to-cost POC revenue recognition or project close. */
export const POST = withApiRoute(
  { roles: ["admin", "accountant", "project", "manager"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const body = await req.json().catch(() => ({}));
    if (!body?.projectId) {
      return NextResponse.json({ success: false, error: "MISSING_PROJECT_ID", message: "projectId is required." }, { status: 400 });
    }
    const actor = { kind: "user" as const, id: ctx.userId, name: ctx.userName ?? undefined, role: ctx.role };
    try {
      await assertProjectsEnabled(ctx.tenantId);
      const res =
        body?.action === "close"
          ? await closeProjectAccounting({ tenantId: ctx.tenantId, projectId: String(body.projectId), asOf: body.asOf, actor })
          : await runProjectRevenueRecognition({
              tenantId: ctx.tenantId,
              projectId: String(body.projectId),
              periodKey: String(body.periodKey || new Date().toISOString().slice(0, 7)),
              asOf: body.asOf,
              actor,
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

