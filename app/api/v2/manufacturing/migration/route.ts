import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { runManufacturingMigration } from "@/lib/manufacturing/migration";

/** MFG-08: GET /api/v2/manufacturing/migration — dry-run MM1..MM4 report & kernel.manufacturing.enabled flag status. */
export const GET = withApiRoute(
  { roles: ["admin", "accountant", "auditor", "inventory", "manager"] },
  async (_req: NextRequest, ctx) => {
    await connectDB();
    const report = await runManufacturingMigration({
      tenantId: ctx.tenantId,
      actor: { kind: "user", id: ctx.userId, name: ctx.userName ?? undefined, role: ctx.role },
      apply: false,
    });
    return NextResponse.json({ success: true, report });
  },
);

/** MFG-08: POST /api/v2/manufacturing/migration — apply MM1..MM4 & turn on settings.kernel.manufacturing.enabled. */
export const POST = withApiRoute(
  { roles: ["admin"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const body = await req.json().catch(() => ({}));
    const report = await runManufacturingMigration({
      tenantId: ctx.tenantId,
      actor: { kind: "user", id: ctx.userId, name: ctx.userName ?? undefined, role: ctx.role },
      apply: Boolean(body?.apply),
    });
    return NextResponse.json({ success: true, report });
  },
);

