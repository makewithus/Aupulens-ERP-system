import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { runProcurementMigration } from "@/lib/purchase/migration";
import { withApiRoute } from "@/lib/platform/access/routeGuard";

/**
 * PRC-08: GET /api/v2/purchase/migration — PRM1..PRM4 dry-run report.
 */
export const GET = withApiRoute(
  { roles: ["admin", "accountant", "auditor", "procurement", "finance", "manager"] },
  async (_req: NextRequest, ctx) => {
    await connectDB();
    const report = await runProcurementMigration({
      tenantId: ctx.tenantId,
      actor: { kind: "user", id: ctx.userId, name: ctx.userName ?? undefined, role: ctx.role },
      apply: false,
    });
    return NextResponse.json({ success: true, report });
  },
);

/**
 * PRC-08: POST /api/v2/purchase/migration — dry-run (`apply: false`) or apply (`apply: true`) PRM1..PRM4.
 */
export const POST = withApiRoute(
  { roles: ["admin"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const body = await req.json().catch(() => ({}));
    const report = await runProcurementMigration({
      tenantId: ctx.tenantId,
      actor: { kind: "user", id: ctx.userId, name: ctx.userName ?? undefined, role: ctx.role },
      apply: Boolean(body?.apply),
    });
    return NextResponse.json({ success: true, report });
  },
);

