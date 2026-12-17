import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { runCrmMigration } from "@/lib/crm/migration";

/** CRM-08: GET /api/v2/crm/migration — Dry-run CM1..CM6 report & settings.kernel.crm.enabled status. */
export const GET = withApiRoute(
  { roles: ["admin", "accountant", "auditor", "sales", "crm", "manager"] },
  async (_req: NextRequest, ctx) => {
    await connectDB();
    const report = await runCrmMigration({
      tenantId: ctx.tenantId,
      actor: { kind: "user", id: ctx.userId, name: ctx.userName ?? undefined, role: ctx.role },
      apply: false,
    });
    return NextResponse.json({ success: true, report });
  },
);

/** CRM-08: POST /api/v2/crm/migration — Apply CM1..CM6 & turn on settings.kernel.crm.enabled. */
export const POST = withApiRoute(
  { roles: ["admin"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const body = await req.json().catch(() => ({}));
    const report = await runCrmMigration({
      tenantId: ctx.tenantId,
      actor: { kind: "user", id: ctx.userId, name: ctx.userName ?? undefined, role: ctx.role },
      apply: Boolean(body?.apply),
    });
    return NextResponse.json({ success: true, report });
  },
);

