import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { listPayoutBanks } from "@/lib/accounting/bankAccounts";
import { HR_PAYROLL_ROLES } from "@/lib/kernel/types";
import { withApiRoute } from "@/lib/platform/access/routeGuard";

/** GET /api/v2/hr/bank-accounts: banks payroll can be paid from. HR cannot read the finance chart of accounts. */
export const GET = withApiRoute({ roles: HR_PAYROLL_ROLES }, async (_req: NextRequest, ctx) => {
  await connectDB();
  return NextResponse.json(await listPayoutBanks(ctx.tenantId));
});
