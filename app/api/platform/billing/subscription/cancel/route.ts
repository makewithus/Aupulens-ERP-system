import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { requireOrgAdmin } from "@/lib/org/rbac";
import { CheckoutError } from "@/lib/platform/billing/checkoutService";
import { cancelRecurringAtPeriodEnd } from "@/lib/platform/billing/recurringService";

export async function POST() {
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

    const result = await cancelRecurringAtPeriodEnd(tenantId, {
      id: String((session.user as any).id ?? session.user.email ?? "unknown"),
      role: String((session.user as any).role ?? "org_admin"),
    });

    return NextResponse.json({
      success: true,
      message: "AutoPay canceled. Your plan stays active until the end of the paid period.",
      data: result,
    });
  } catch (err: unknown) {
    if (err instanceof CheckoutError) {
      return NextResponse.json(
        { success: false, message: err.message, details: err.details },
        { status: err.statusCode },
      );
    }

    console.error("Cancel AutoPay error:", err);
    return NextResponse.json(
      { success: false, message: (err as Error).message || "Internal server error" },
      { status: 500 },
    );
  }
}
