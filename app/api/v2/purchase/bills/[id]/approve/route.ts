import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { approveMatchedVendorBill, ProcurementMatchError } from "@/lib/purchase/threeWayMatch";
import { withApiRoute } from "@/lib/platform/access/routeGuard";

/**
 * PRC-03 / PRC-04: POST /api/v2/purchase/bills/[id]/approve — Run 3-way match, clear GRNI,
 * split price variance (on-hand Inventory vs COGS), post via `postEvent`, and update PO `billedQty`.
 */
export const POST = withApiRoute<{ id: string }>(
  { roles: ["admin", "master-admin", "finance", "accountant"] },
  async (req: NextRequest, ctx, { params }) => {
    try {
      await connectDB();
      const { id } = await params;
      const body = await req.json().catch(() => ({}));
      const overrideHold = Boolean(body?.overrideHold);
      if (overrideHold && ctx.role !== "admin" && ctx.role !== "finance") {
        return NextResponse.json(
          { success: false, code: "FORBIDDEN_OVERRIDE", error: "Only admin or finance roles may override a 3-way match hold." },
          { status: 403 },
        );
      }

      const res = await approveMatchedVendorBill({
        tenantId: ctx.tenantId,
        billId: id,
        actor: {
          kind: "user",
          id: ctx.userId,
          name: ctx.userName ?? undefined,
          role: ctx.role,
        },
        overrideHold,
        overrideReason: body?.overrideReason ? String(body.overrideReason) : undefined,
        tds: body?.tds,
        date: body?.date,
        idempotencyKey: body?.idempotencyKey ? String(body.idempotencyKey) : undefined,
      });

      return NextResponse.json({
        success: true,
        bill: res.bill,
        journalEntryId: String(res.journalEntryId),
        poNumber: res.poNumber,
        match: res.match,
      });
    } catch (err) {
      if (err instanceof ProcurementMatchError) {
        return NextResponse.json(
          { success: false, code: err.code, error: err.message, details: err.details },
          { status: err.status },
        );
      }
      throw err;
    }
  },
);

