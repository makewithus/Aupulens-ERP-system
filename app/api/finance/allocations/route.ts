import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import AllocationSchedule from "@/models/finance/AllocationSchedule";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { lockResponse } from "@/lib/accounting/lockResponse";
import { PostingRuleError } from "@/lib/accounting/posting";
import { AllocationError, createAllocationSchedule, executeDriverAllocation } from "@/lib/accounting/allocations";

const FINANCE_ROLES = ["admin", "master-admin", "finance", "accountant"] as const;

export const GET = withApiRoute({ roles: [...FINANCE_ROLES, "auditor", "owner"] }, async (_req, ctx) => {
  await connectDB();
  const schedules = await AllocationSchedule.find({ tenantId: ctx.tenantId }).sort({ createdAt: -1 }).lean();
  return NextResponse.json({ schedules });
});

export const POST = withApiRoute({ roles: FINANCE_ROLES }, async (req, ctx) => {
  await connectDB();
  const body = await req.json().catch(() => null);
  try {
    if (body?.action === "run") {
      const result = await executeDriverAllocation(ctx.tenantId, String(body?.scheduleId ?? ""), {
        poolMinor: Number(body?.poolMinor ?? 0),
        date: body?.date ? new Date(body.date) : new Date(),
        ref: body?.ref,
        userId: ctx.userId,
      });
      return NextResponse.json({ result });
    }
    const schedule = await createAllocationSchedule(ctx.tenantId, {
      name: String(body?.name ?? ""),
      targetAccountId: String(body?.targetAccountId ?? ""),
      offsetAccountId: String(body?.offsetAccountId ?? ""),
      driverType: body?.driverType ?? "custom",
      frequency: body?.frequency,
      targets: Array.isArray(body?.targets) ? body.targets : [],
      createdBy: ctx.userId,
    });
    return NextResponse.json({ schedule }, { status: 201 });
  } catch (err) {
    if (err instanceof AllocationError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    if (err instanceof PostingRuleError) return NextResponse.json(err.body, { status: err.status });
    const refused = lockResponse(err);
    if (refused) return refused;
    throw err;
  }
});

