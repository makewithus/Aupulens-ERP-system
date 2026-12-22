import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { runInventoryMigration } from "@/lib/inventory/migration";
import { withApiRoute } from "@/lib/platform/access/routeGuard";

/**
 * INV-10: GET /api/v2/inventory/migration — non-mutating IM1..IM5 dry-run report.
 */
export const GET = withApiRoute(
  { roles: ["admin", "accountant", "auditor", "inventory", "manager"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const sp = (req.nextUrl ?? new URL(req.url)).searchParams;
    const report = await runInventoryMigration({
      tenantId: ctx.tenantId,
      actor: {
        kind: "user",
        id: ctx.userId,
        name: ctx.userName ?? undefined,
        role: ctx.role,
      },
      apply: false,
      cutOverDate: sp.get("cutOverDate") || undefined,
      openingOffsetAccountId: sp.get("openingOffsetAccountId") || undefined,
    });
    return NextResponse.json({ success: true, report });
  },
);

/**
 * INV-10: POST /api/v2/inventory/migration — run dry-run (`apply: false`) or execute IM1..IM5 (`apply: true`).
 */
export const POST = withApiRoute(
  { roles: ["admin"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const body = await req.json().catch(() => ({}));
    const apply = Boolean(body?.apply);
    try {
      const report = await runInventoryMigration({
        tenantId: ctx.tenantId,
        actor: {
          kind: "user",
          id: ctx.userId,
          name: ctx.userName ?? undefined,
          role: ctx.role,
        },
        apply,
        cutOverDate: body?.cutOverDate,
        openingOffsetAccountId: body?.openingOffsetAccountId,
      });
      return NextResponse.json({ success: true, report });
    } catch (err: any) {
      const msg = String(err?.message || "Inventory migration failed.");
      const isValidation = /cannot post im2|cannot run im2|invalid cutoverdate|openingoffsetaccountid/i.test(msg);
      return NextResponse.json({ success: false, error: msg }, { status: isValidation ? 422 : 500 });
    }
  },
);

