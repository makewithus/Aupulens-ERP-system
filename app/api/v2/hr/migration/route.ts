import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { runHrMigration } from "@/lib/hr/migration";

/** HR-10: GET /api/v2/hr/migration — dry-run HM1..HM5 report & kernel.hr.enabled flag status. */
export const GET = withApiRoute(
  { roles: ["admin", "accountant", "auditor", "hr", "finance", "manager"] },
  async (_req: NextRequest, ctx) => {
    await connectDB();
    const report = await runHrMigration({
      tenantId: ctx.tenantId,
      actor: { kind: "user", id: ctx.userId, name: ctx.userName ?? undefined, role: ctx.role },
      apply: false,
    });
    return NextResponse.json({ success: true, report });
  },
);

/** HR-10: POST /api/v2/hr/migration — dry-run (`apply: false`) or apply (`apply: true`) HM1..HM5. */
export const POST = withApiRoute(
  { roles: ["admin"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const body = await req.json().catch(() => ({}));
    const report = await runHrMigration({
      tenantId: ctx.tenantId,
      actor: { kind: "user", id: ctx.userId, name: ctx.userName ?? undefined, role: ctx.role },
      apply: Boolean(body?.apply),
    });
    return NextResponse.json({ success: true, report });
  },
);

