import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { cancelSalesEinvoice, generateSalesEinvoice, SalesEngineError } from "@/lib/sales/salesEngine";

/**
 * SAL-04: POST /api/v2/sales/einvoice/[invoiceId] — Idempotent IRN + E-Way Bill generation via GSP adapter.
 */
export const POST = withApiRoute<{ invoiceId: string }>(
  { roles: ["admin", "sales", "finance", "accountant", "manager"], module: "sales" },
  async (req: NextRequest, ctx, { params }) => {
    try {
      await connectDB();
      const { invoiceId } = await params;
      const body = await req.json().catch(() => ({}));
      const res = await generateSalesEinvoice(ctx.tenantId, invoiceId, {
        generateEway: body.generateEway !== false && (body.distanceKm !== undefined || body.toPincode !== undefined || body.generateEway === true),
        fromPincode: body.fromPincode,
        toPincode: body.toPincode,
        distanceKm: body.distanceKm !== undefined ? Number(body.distanceKm) : undefined,
        transportMode: body.transportMode,
        vehicleNumber: body.vehicleNumber,
      });
      return NextResponse.json({ success: true, ...res });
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

/**
 * SAL-04: DELETE /api/v2/sales/einvoice/[invoiceId] — Cancel IRN / E-Way Bill within GST cancellation window.
 */
export const DELETE = withApiRoute<{ invoiceId: string }>(
  { roles: ["admin", "sales", "finance", "accountant", "manager"], module: "sales" },
  async (req: NextRequest, ctx, { params }) => {
    try {
      await connectDB();
      const { invoiceId } = await params;
      const body = await req.json().catch(() => ({}));
      const res = await cancelSalesEinvoice(ctx.tenantId, invoiceId, {
        reasonCode: body.reasonCode,
        remarks: body.remarks,
        cancelEwayOnly: body.cancelEwayOnly === true,
      });
      return NextResponse.json({ success: true, ...res });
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

