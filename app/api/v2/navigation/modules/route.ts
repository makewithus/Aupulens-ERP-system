import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import { getAccessibleModules } from "@/lib/middleware/moduleGate";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { resolveEntitlements } from "@/lib/platform/entitlements/resolve";

/** NAV-03: the modules this company has, for any signed-in user's header. Same rule as `/api/admin/org-settings`. */
export const GET = withApiRoute({}, async (_req, ctx) => {
  await connectDB();
  const org = await Organization.findOne({ subdomain: ctx.tenantId })
    .select("tier subscriptionStatus settings.enabledModules")
    .lean<{ tier?: string; subscriptionStatus?: string; settings?: { enabledModules?: string[] } } | null>();
  if (!org) return NextResponse.json({ error: "Company not found" }, { status: 404 });
  const entitlements = await resolveEntitlements(ctx.tenantId);
  const modules = getAccessibleModules(
    org.tier,
    org.settings?.enabledModules ?? [],
    org.subscriptionStatus,
    entitlements.source === "assigned" ? entitlements.modules : undefined,
  );
  return NextResponse.json({ success: true, data: { modules } });
});
