import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { requireOrgAdmin } from "@/lib/org/rbac";
import { CheckoutError } from "@/lib/platform/billing/checkoutService";
import { completeRecurringAuthorization } from "@/lib/platform/billing/recurringService";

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

    const { razorpayPaymentId, razorpaySubscriptionId, razorpaySignature } = body || {};
    for (const [name, value] of Object.entries({ razorpayPaymentId, razorpaySubscriptionId, razorpaySignature })) {
      if (!value || typeof value !== "string") {
        return NextResponse.json({ success: false, message: `Missing or invalid ${name}` }, { status: 400 });
      }
    }

    const result = await completeRecurringAuthorization({
      tenantId,
      razorpayPaymentId: razorpayPaymentId.trim(),
      razorpaySubscriptionId: razorpaySubscriptionId.trim(),
      razorpaySignature: razorpaySignature.trim(),
    });

    return NextResponse.json({ success: true, message: "AutoPay subscription is active.", data: result });
  } catch (err: unknown) {
    if (err instanceof CheckoutError) {
      return NextResponse.json(
        { success: false, message: err.message, details: err.details },
        { status: err.statusCode },
      );
    }

    console.error("Verify recurring authorization error:", err);
    return NextResponse.json(
      { success: false, message: (err as Error).message || "Internal server error" },
      { status: 500 },
    );
  }
}
