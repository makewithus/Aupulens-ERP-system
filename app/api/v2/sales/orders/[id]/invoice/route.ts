import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { invoiceDeliveredSaleOrder, SalesEngineError } from "@/lib/sales/salesEngine";

/**
 * SAL-03: POST /api/v2/sales/orders/[id]/invoice — Issue an invoice from delivered (or ordered) quantities.
 */
export const POST = withApiRoute<{ id: string }>(
  { roles: ["admin", "sales", "finance", "accountant", "manager"], module: "sales" },
  async (req: NextRequest, ctx, { params }) => {
    try {
      await connectDB();
      const { id } = await params;
      const body = await req.json().catch(() => ({}));
      const result = await invoiceDeliveredSaleOrder({
        tenantId: ctx.tenantId,
        orderId: id,
        actor: {
          kind: "user",
          id: ctx.userId,
          role: ctx.role,
        },
        invoiceDate: body.invoiceDate,
        dueDate: body.dueDate,
        exportUnderLut: Boolean(body.exportUnderLut),
        lutNumber: body.lutNumber,
        lutValidTo: body.lutValidTo,
        tdsSection: body.tdsSection,
        tdsRate: body.tdsRate !== undefined ? Number(body.tdsRate) : undefined,
        deferRevenue: body.deferRevenue === true,
        requestIrn: body.requestIrn === true,
        lineQuantities: body.lineQuantities,
        idempotencyKey: req.headers.get("idempotency-key") || body.idempotencyKey,
      });
      return NextResponse.json({ success: true, ...result }, { status: 201 });
    } catch (err) {
      if (err instanceof SalesEngineError) {
        return NextResponse.json(
          { success: false, code: err.code, error: err.message, details: err.details },
          { status: err.status },
        );
      }
      throw err;
    }
  },
);

