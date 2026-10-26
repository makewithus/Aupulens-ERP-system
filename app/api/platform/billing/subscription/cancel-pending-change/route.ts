import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { requireOrgAdmin } from "@/lib/org/rbac";
import { cancelScheduledPlanChange, CheckoutError } from "@/lib/platform/billing/checkoutService";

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

    const result = await cancelScheduledPlanChange(tenantId);

    return NextResponse.json({
      success: true,
      message: "Scheduled plan change has been canceled. Your existing plan will renew normally.",
      data: result,
    });
  } catch (err: unknown) {
    if (err instanceof CheckoutError) {
      return NextResponse.json(
        { success: false, message: err.message, details: err.details },
        { status: err.statusCode },
      );
    }

    console.error("Cancel scheduled plan change error:", err);
    return NextResponse.json(
      { success: false, message: (err as Error).message || "Internal server error" },
      { status: 500 },
    );
  }
}
