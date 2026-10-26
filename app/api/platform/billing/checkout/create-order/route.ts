import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { requireOrgAdmin } from "@/lib/org/rbac";
import { createCheckoutOrder, CheckoutError } from "@/lib/platform/billing/checkoutService";
import { BILLING_CYCLE_VALUES, PLAN_KEY_VALUES, type PlanKeyType, type BillingCycle } from "@/lib/constants/statuses";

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

    const { planKey, billingCycle = "monthly" } = body || {};

    if (!planKey || !(PLAN_KEY_VALUES as readonly string[]).includes(planKey)) {
      return NextResponse.json(
        { success: false, message: `Invalid or missing planKey: "${planKey}"` },
        { status: 400 },
      );
    }

    if (!BILLING_CYCLE_VALUES.includes(billingCycle)) {
      return NextResponse.json(
        { success: false, message: `Invalid billingCycle: "${billingCycle}"` },
        { status: 400 },
      );
    }

    const result = await createCheckoutOrder({
      tenantId,
      targetPlanKey: planKey as PlanKeyType,
      billingCycle: billingCycle as BillingCycle,
    });

    return NextResponse.json({
      success: true,
      data: {
        orderId: result.order.id,
        amount: result.pricing.netAmount,
        amountPaise: result.pricing.amountPaise,
        currency: result.pricing.currency,
        keyId: result.keyId,
        planKey,
        billingCycle,
        isProrated: result.pricing.isProrated,
        unusedCredit: result.pricing.unusedCredit,
      },
    });
  } catch (err: unknown) {
    if (err instanceof CheckoutError) {
      return NextResponse.json(
        { success: false, message: err.message, details: err.details },
        { status: err.statusCode },
      );
    }

    console.error("Create checkout order error:", err);
    return NextResponse.json(
      { success: false, message: (err as Error).message || "Internal server error" },
      { status: 500 },
    );
  }
}
