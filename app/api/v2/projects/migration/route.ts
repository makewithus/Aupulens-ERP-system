import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { runProjectsMigration } from "@/lib/projects/migration";

/** PRJ-08: GET /api/v2/projects/migration — Dry-run PJM1..PJM3 report & kernel.projects.enabled status. */
export const GET = withApiRoute(
  { roles: ["admin", "accountant", "auditor", "project", "manager"] },
  async (_req: NextRequest, ctx) => {
    await connectDB();
    const report = await runProjectsMigration({ tenantId: ctx.tenantId, apply: false });
    return NextResponse.json({ success: true, report });
  },
);

/** PRJ-08: POST /api/v2/projects/migration — Apply PJM1..PJM3 & turn on settings.kernel.projects.enabled. */
export const POST = withApiRoute(
  { roles: ["admin"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const body = await req.json().catch(() => ({}));
    const report = await runProjectsMigration({ tenantId: ctx.tenantId, apply: Boolean(body?.apply) });
    return NextResponse.json({ success: true, report });
  },
);

