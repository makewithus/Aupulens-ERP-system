import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { runLogisticsMigration } from "@/lib/logistics/migration";

/** LOG-07: GET /api/v2/logistics/migration — Dry-run LM1..LM4 report & modules.logistics.enabled status. */
export const GET = withApiRoute(
  { roles: ["admin", "accountant", "auditor", "inventory", "manufacturing", "manager"] },
  async (_req: NextRequest, ctx) => {
    await connectDB();
    const report = await runLogisticsMigration({
      tenantId: ctx.tenantId,
      actor: { kind: "user", id: ctx.userId, name: ctx.userName ?? undefined, role: ctx.role },
      apply: false,
    });
    return NextResponse.json({ success: true, report });
  },
);

/** LOG-07: POST /api/v2/logistics/migration — Apply LM1..LM4 & turn on settings.modules.logistics.enabled. */
export const POST = withApiRoute(
  { roles: ["admin"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const body = await req.json().catch(() => ({}));
    const report = await runLogisticsMigration({
      tenantId: ctx.tenantId,
      actor: { kind: "user", id: ctx.userId, name: ctx.userName ?? undefined, role: ctx.role },
      apply: Boolean(body?.apply),
    });
    return NextResponse.json({ success: true, report });
  },
);

