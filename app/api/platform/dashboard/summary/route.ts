import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import AdminUser from "@/models/platform/AdminUser";
import PlatformAuditLog from "@/models/platform/PlatformAuditLog";
import { getAdminActorFromRequest } from "@/lib/platform/auth/adminSession";
import { requireCapability, AdminForbiddenError } from "@/lib/platform/auth/adminRbac";
import { ADMIN_CAPABILITY } from "@/lib/constants/statuses";
import { countOrganizations } from "@/lib/platform/tenancy/crossTenant";
import { getPlatformAiUsageSummary } from "@/lib/platform/ai/dashboard";
import { getDashboardKpis, getDashboardPanels } from "@/lib/platform/dashboard";

/**
 * Every number here is either a real, live query result or an explicit
 * `available: false` empty state with a reason — never a placeholder figure
 * (Hard Rule 3). Billing (MRR/ARR) stays an honest empty state — see
 * docs/admin/OPEN_QUESTIONS.md #4 — since Phase 4 built AI usage but no
 * platform-billing/payment integration exists.
 */
export async function GET(request: Request) {
  const actor = await getAdminActorFromRequest(request);
  if (!actor) {
    return NextResponse.json({ success: false, message: "Not authenticated." }, { status: 401 });
  }

  try {
    await requireCapability(actor, ADMIN_CAPABILITY.VIEW_DASHBOARD);
    await connectDB();
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    const [organizationCount, adminUserCount, auditEventsToday, aiUsage, kpis, panels] = await Promise.all([
      countOrganizations(actor, "platform dashboard summary view"),
      AdminUser.countDocuments({}),
      PlatformAuditLog.countDocuments({ createdAt: { $gte: startOfToday } }),
      getPlatformAiUsageSummary(actor, "platform dashboard summary view"),
      getDashboardKpis(actor, "platform dashboard summary view"),
      getDashboardPanels(actor, "platform dashboard summary view"),
    ]);

    return NextResponse.json({
      success: true,
      data: {
        organizationCount,
        adminUserCount,
        auditEventsToday,
        aiUsage: { available: true, ...aiUsage },
        billing: { available: true, reason: "Payments are collected through Razorpay (test mode until live payments are approved). Contracted MRR/ARR are assigned plan prices; recurring MRR/ARR count only active AutoPay subscriptions. Collected revenue and payment success rates are in the billing analytics API." },
        kpis,
        panels,
      },
    });
  } catch (err) {
    if (err instanceof AdminForbiddenError) {
      return NextResponse.json({ success: false, message: err.message }, { status: 403 });
    }
    throw err;
  }
}
