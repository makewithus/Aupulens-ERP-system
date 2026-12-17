import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import RevenueSchedule from "@/models/sales/RevenueSchedule";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { issueSubscriptionInvoice, runRevenueRecognitionForTenant } from "@/lib/sales/subscriptions";

/**
 * SAL-05: GET /api/v2/sales/subscriptions/recognise — Inspect active & completed revenue schedules.
 */
export const GET = withApiRoute(
  { roles: ["admin", "sales", "finance", "accountant", "auditor", "manager"], module: "sales" },
  async (_req: NextRequest, ctx) => {
    await connectDB();
    const schedules = await RevenueSchedule.find({ tenantId: ctx.tenantId })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    return NextResponse.json({ success: true, schedules });
  },
);

/**
 * SAL-05: POST /api/v2/sales/subscriptions/recognise — Issue a subscription invoice or run period recognition.
 */
export const POST = withApiRoute(
  { roles: ["admin", "sales", "finance", "accountant", "manager"], module: "sales" },
  async (req: NextRequest, ctx) => {
    try {
      await connectDB();
      const body = await req.json().catch(() => ({}));
      const actor = { kind: "user" as const, id: ctx.userId, role: ctx.role };
      if (body.subscriptionId) {
        const issued = await issueSubscriptionInvoice({
          tenantId: ctx.tenantId,
          subscriptionId: String(body.subscriptionId),
          actor,
          invoiceDate: body.invoiceDate,
          serviceMonths: body.serviceMonths !== undefined ? Number(body.serviceMonths) : undefined,
          idempotencyKey: req.headers.get("idempotency-key") || body.idempotencyKey,
        });
        return NextResponse.json({ success: true, ...issued }, { status: 201 });
      }
      const res = await runRevenueRecognitionForTenant(ctx.tenantId, {
        asOf: body.asOf ? new Date(String(body.asOf)) : new Date(),
        actor,
      });
      return NextResponse.json({ success: true, ...res });
    } catch (err: any) {
      return NextResponse.json(
        { success: false, error: err?.message ?? "Revenue recognition operation failed" },
        { status: err?.status ?? 422 },
      );
    }
  },
);

