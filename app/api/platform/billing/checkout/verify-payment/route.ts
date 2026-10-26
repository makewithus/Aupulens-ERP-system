import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { requireOrgAdmin } from "@/lib/org/rbac";
import { completeCheckoutPayment, CheckoutError } from "@/lib/platform/billing/checkoutService";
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

    const {
      razorpayPaymentId,
      razorpayOrderId,
      razorpaySignature,
      planKey,
      billingCycle = "monthly",
    } = body || {};

    if (!razorpayPaymentId || typeof razorpayPaymentId !== "string") {
      return NextResponse.json(
        { success: false, message: "Missing or invalid razorpayPaymentId" },
        { status: 400 },
      );
    }

    if (!razorpayOrderId || typeof razorpayOrderId !== "string") {
      return NextResponse.json(
        { success: false, message: "Missing or invalid razorpayOrderId" },
        { status: 400 },
      );
    }

    if (!razorpaySignature || typeof razorpaySignature !== "string") {
      return NextResponse.json(
        { success: false, message: "Missing or invalid razorpaySignature" },
        { status: 400 },
      );
    }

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

    const result = await completeCheckoutPayment({
      tenantId,
      targetPlanKey: planKey as PlanKeyType,
      billingCycle: billingCycle as BillingCycle,
      razorpayPaymentId: razorpayPaymentId.trim(),
      razorpayOrderId: razorpayOrderId.trim(),
      razorpaySignature: razorpaySignature.trim(),
    });

    return NextResponse.json({
      success: true,
      message: `Plan successfully upgraded to ${result.planKey}.`,
      data: result,
    });
  } catch (err: unknown) {
    if (err instanceof CheckoutError) {
      return NextResponse.json(
        { success: false, message: err.message, details: err.details },
        { status: err.statusCode },
      );
    }

    console.error("Complete checkout payment error:", err);
    return NextResponse.json(
      { success: false, message: (err as Error).message || "Internal server error" },
      { status: 500 },
    );
  }
}
