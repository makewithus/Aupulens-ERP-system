import { NextRequest, NextResponse } from "next/server";
import { getAdminActorFromRequest } from "@/lib/platform/auth/adminSession";
import { hasCapability, requireCapability, AdminForbiddenError } from "@/lib/platform/auth/adminRbac";
import { ADMIN_CAPABILITY } from "@/lib/constants/statuses";
import { runScheduledBillingOperations } from "@/lib/platform/billing/scheduledWorker";

export async function POST(req: NextRequest) {
  try {
    // 1. Check Bearer token authentication (for automated cron daemons)
    const authHeader = req.headers.get("authorization");
    const cronSecret = process.env.CRON_SECRET;
    const isCronAuthorized =
      cronSecret &&
      cronSecret.trim().length > 0 &&
      authHeader &&
      authHeader.trim() === `Bearer ${cronSecret.trim()}`;

    // 2. Or check for Platform Admin capability
    let isAdminAuthorized = false;
    if (!isCronAuthorized) {
      const adminActor = await getAdminActorFromRequest(req);
      if (!adminActor) {
        return NextResponse.json(
          { success: false, message: "Unauthorized: Invalid cron secret or missing admin session." },
          { status: 401 },
        );
      }
      const canManageJobs = await hasCapability(
        adminActor,
        ADMIN_CAPABILITY.MANAGE_SCHEDULED_JOBS,
      );
      const canManageBilling = await hasCapability(
        adminActor,
        ADMIN_CAPABILITY.MANAGE_BILLING,
      );
      isAdminAuthorized = canManageJobs || canManageBilling;
      if (!isAdminAuthorized) {
        try {
          await requireCapability(adminActor, ADMIN_CAPABILITY.MANAGE_SCHEDULED_JOBS);
        } catch (err) {
          if (err instanceof AdminForbiddenError) {
            return NextResponse.json({ success: false, message: err.message }, { status: 403 });
          }
          throw err;
        }
      }
    }

    // 3. Execute scheduled operations safely
    const result = await runScheduledBillingOperations(new Date());

    return NextResponse.json({
      success: result.errors.length === 0,
      timestamp: new Date().toISOString(),
      data: result,
    });
  } catch (err: unknown) {
    console.error("Scheduled billing operations cron error:", err);
    return NextResponse.json(
      {
        success: false,
        message: (err as Error).message || "Internal server error during scheduled billing operations.",
      },
      { status: 500 },
    );
  }
}
