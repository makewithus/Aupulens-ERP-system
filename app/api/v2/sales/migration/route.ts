import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { runSalesMigration } from "@/lib/sales/migration";

/**
 * SAL-08: GET /api/v2/sales/migration — Dry-run SM1..SM6 migration preview + kernel.sales.enabled flag.
 */
export const GET = withApiRoute(
  { roles: ["admin", "sales", "accountant", "auditor", "finance", "manager"] },
  async (_req: NextRequest, ctx) => {
    await connectDB();
    const report = await runSalesMigration({
      tenantId: ctx.tenantId,
      actor: { kind: "user", id: ctx.userId, name: ctx.userName ?? undefined, role: ctx.role },
      apply: false,
    });
    return NextResponse.json({
      success: true,
      kernelEnabled: report.steps.sm6KernelSalesEnabled,
      report,
    });
  },
);

/**
 * SAL-08: POST /api/v2/sales/migration — Dry-run (`apply: false`) or apply (`apply: true`) SM1..SM6.
 */
export const POST = withApiRoute(
  { roles: ["admin"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const body = await req.json().catch(() => ({}));
    const report = await runSalesMigration({
      tenantId: ctx.tenantId,
      actor: { kind: "user", id: ctx.userId, name: ctx.userName ?? undefined, role: ctx.role },
      apply: Boolean(body?.apply),
    });
    return NextResponse.json({
      success: true,
      kernelEnabled: report.steps.sm6KernelSalesEnabled,
      report,
    });
  },
);

