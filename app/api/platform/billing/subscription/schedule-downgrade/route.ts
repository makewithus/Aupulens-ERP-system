import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { requireOrgAdmin } from "@/lib/org/rbac";
import { schedulePlanDowngrade, CheckoutError } from "@/lib/platform/billing/checkoutService";
import { PLAN_KEY, PLAN_KEY_VALUES, type PlanKeyType } from "@/lib/constants/statuses";

export async function POST(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    const tenantId = (session.user as any).tenantId as string | undefined;
    if (!tenantId) {
      return NextResponse.json({ success: false, message: "Unauthorized: Missing tenant ID" }, { status: 401 });
    }

    try {
      requireOrgAdmin(session);
    } catch {
      return NextResponse.json(
        { success: false, message: "Forbidden: Org admin role required" },
        { status: 403 },
      );
    }

    let body: any;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ success: false, message: "Invalid JSON body" }, { status: 400 });
    }

    const { targetPlanKey } = body || {};

    if (
      !targetPlanKey ||
      !(PLAN_KEY_VALUES as readonly string[]).includes(targetPlanKey) ||
      targetPlanKey === PLAN_KEY.CUSTOM
    ) {
      return NextResponse.json(
        { success: false, message: `Invalid or missing targetPlanKey: "${targetPlanKey}"` },
        { status: 400 },
      );
    }

    const result = await schedulePlanDowngrade({
      tenantId,
      targetPlanKey: targetPlanKey as PlanKeyType,
    });

    return NextResponse.json({
      success: true,
      message: `Plan downgrade to ${result.targetPlanKey} scheduled for ${result.effectiveFrom.toISOString()}. Current access remains active until then.`,
      data: result,
    });
  } catch (err: unknown) {
    if (err instanceof CheckoutError) {
      return NextResponse.json(
        { success: false, message: err.message, details: err.details },
        { status: err.statusCode },
      );
    }

    console.error("Schedule downgrade error:", err);
    return NextResponse.json(
      { success: false, message: (err as Error).message || "Internal server error" },
      { status: 500 },
    );
  }
}
