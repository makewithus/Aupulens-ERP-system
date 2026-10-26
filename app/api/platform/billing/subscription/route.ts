import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import connectDB from "@/lib/db";
import { requireOrgAdmin } from "@/lib/org/rbac";
import PlatformSubscription, {
  PLATFORM_SUBSCRIPTION_STATUS,
} from "@/models/platform/PlatformSubscription";
import OrganizationEntitlement from "@/models/platform/OrganizationEntitlement";
import { resolveEntitlements } from "@/lib/platform/entitlements/resolve";
import { PLAN_DEFINITIONS } from "@/lib/platform/entitlements/planCatalog";
import { PLAN_KEY_LABELS, type PlanKeyType } from "@/lib/constants/statuses";
import { getApprovedPriceList } from "@/lib/platform/billing/planPricing";

export async function GET(req: NextRequest) {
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

    await connectDB();

    // 1. Current resolved active entitlements (includes limits, modules, feature flags)
    const resolved = await resolveEntitlements(tenantId);

    // 2. Raw entitlement document to inspect pendingChange
    const rawEntitlement = await OrganizationEntitlement.findOne({ tenantId }).lean();

    // 3. Current active subscription contract
    const subscription = await PlatformSubscription.findOne({
      tenantId,
      status: { $in: [PLATFORM_SUBSCRIPTION_STATUS.ACTIVE, PLATFORM_SUBSCRIPTION_STATUS.PAST_DUE] },
    }).lean();

    // 4. Formatted plan catalog for UI cards, priced from the same source checkout charges
    const approvedPrices = await getApprovedPriceList();
    const catalog = Object.entries(PLAN_DEFINITIONS).map(([key, def]) => ({
      key,
      name: PLAN_KEY_LABELS[key as PlanKeyType] || key,
      priceMonthly: approvedPrices[key].priceMonthly,
      priceYearly: approvedPrices[key].priceYearly,
      isCustom: def.isCustom ?? false,
      features: def.features,
    }));

    return NextResponse.json({
      success: true,
      data: {
        currentPlan: resolved.planKey,
        currentModules: resolved.modules,
        currentLimits: resolved.limits,
        pendingChange: rawEntitlement?.pendingChange || null,
        subscription: subscription
          ? {
              status: subscription.status,
              billingCycle: subscription.billingCycle,
              amount: subscription.amount,
              currency: subscription.currency,
              currentPeriodStart: subscription.currentPeriodStart,
              currentPeriodEnd: subscription.currentPeriodEnd,
              cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
              gracePeriodEndsAt: subscription.gracePeriodEndsAt ?? null,
              autoPay: Boolean(subscription.razorpaySubscriptionId),
            }
          : null,
        catalog,
      },
    });
  } catch (error: unknown) {
    console.error("Subscription details fetch error:", error);
    return NextResponse.json(
      { success: false, message: (error as Error).message || "Internal server error" },
      { status: 500 },
    );
  }
}
