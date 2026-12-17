import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import LandedCost, { LANDED_COST_METHODS, type LandedCostMethod } from "@/models/inventory/LandedCost";
import { applyLandedCost } from "@/lib/inventory/landedCost";
import { InventoryValuationError } from "@/lib/inventory/valuation";
import { withApiRoute } from "@/lib/platform/access/routeGuard";

const ALLOWED_ROLES = ["admin", "inventory", "manager", "warehouse", "procurement", "finance", "accountant", "auditor"];
const APPLY_ROLES = ["admin", "inventory", "manager", "procurement", "finance", "accountant"];

/**
 * INV-07: GET /api/v2/inventory/landed-costs — list landed cost allocations for tenant.
 */
export const GET = withApiRoute(
  { roles: ALLOWED_ROLES },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const sp = (req.nextUrl ?? new URL(req.url)).searchParams;
    const limit = Math.min(200, Math.max(1, Number(sp.get("limit") || 50)));
    const transferId = sp.get("transferId")?.trim() || undefined;
    const filter: Record<string, unknown> = { tenantId: ctx.tenantId };
    if (transferId) filter.transferIds = transferId;

    const docs = await LandedCost.find(filter).sort({ date: -1, _id: -1 }).limit(limit).lean();
    return NextResponse.json({ success: true, landedCosts: docs });
  },
);

/**
 * INV-07: POST /api/v2/inventory/landed-costs — apply freight/duty/handling across receipt layers.
 */
export const POST = withApiRoute(
  { roles: APPLY_ROLES },
  async (req: NextRequest, ctx) => {
    try {
      await connectDB();
      const body = await req.json();
      const transferIds = Array.isArray(body?.transferIds) ? body.transferIds.map(String) : [];
      const methodRaw = String(body?.method || "value") as LandedCostMethod;
      if (!LANDED_COST_METHODS.includes(methodRaw)) {
        return NextResponse.json({ success: false, error: `Invalid landed cost method: ${methodRaw}` }, { status: 422 });
      }
      const totalMinor =
        body?.totalMinor !== undefined
          ? Number(body.totalMinor)
          : body?.amount !== undefined
            ? Math.round(Number(body.amount) * 100)
            : NaN;

      const res = await applyLandedCost({
        tenantId: ctx.tenantId,
        transferIds,
        poId: body?.poId ? String(body.poId) : undefined,
        billId: body?.billId ? String(body.billId) : undefined,
        clearingAccountId: body?.clearingAccountId ? String(body.clearingAccountId) : undefined,
        totalMinor,
        method: methodRaw,
        weightsByItemId: body?.weightsByItemId,
        date: body?.date,
        actor: {
          kind: "user",
          id: ctx.userId,
          name: ctx.userName ?? undefined,
          role: ctx.role,
        },
        idempotencyKey: body?.idempotencyKey ? String(body.idempotencyKey) : undefined,
      });

      return NextResponse.json({ success: true, deduped: res.deduped, landedCost: res.doc }, { status: res.deduped ? 200 : 201 });
    } catch (err) {
      if (err instanceof InventoryValuationError) {
        return NextResponse.json({ success: false, code: err.code, error: err.message }, { status: err.status });
      }
      throw err;
    }
  },
);

