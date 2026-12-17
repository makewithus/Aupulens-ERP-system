import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import LeaveBalance from "@/models/hr/LeaveBalance";
import {
  accrueLeaveBalances,
  applyLeaveDecision,
  availableFromBalanceDoc,
  HrAttendanceLeaveError,
} from "@/lib/hr/attendanceAndLeave";

const balanceActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("accrue"),
    year: z.number().int().min(2000).max(2100),
    accruals: z
      .array(
        z.object({
          employeeId: z.string().min(1),
          leaveType: z.enum(["casual", "sick", "earned", "unpaid"]),
          openingDelta: z.number().optional(),
          accruedDelta: z.number().optional(),
          encashedDelta: z.number().optional(),
          lapsedDelta: z.number().optional(),
        }),
      )
      .min(1),
  }),
  z.object({
    action: z.literal("decide_leave"),
    leaveRequestId: z.string().min(1),
    decision: z.enum(["approve", "reject", "cancel"]),
    reason: z.string().optional(),
  }),
]);

/** HR-07: GET /api/v2/hr/leave/balances?year=2026&employeeId=... */
export const GET = withApiRoute(
  { roles: ["admin", "hr", "manager", "employee", "accountant", "auditor", "finance"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const sp = (req.nextUrl ?? new URL(req.url)).searchParams;
    const year = Number(sp.get("year") ?? new Date().getUTCFullYear());
    const employeeId = sp.get("employeeId");
    const filter: Record<string, unknown> = { tenantId: ctx.tenantId, year };
    if (employeeId) filter.employeeId = employeeId;

    const rows = await LeaveBalance.find(filter).sort({ employeeId: 1, leaveType: 1 }).lean<any[]>();
    return NextResponse.json({
      success: true,
      year,
      balances: rows.map((r) => ({ ...r, available: availableFromBalanceDoc(r) })),
    });
  },
);

/** HR-07: POST /api/v2/hr/leave/balances — accrue balances or apply atomic leave decision. */
export const POST = withApiRoute(
  { roles: ["admin", "hr", "manager"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const raw = await req.json().catch(() => null);
    const parsed = balanceActionSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid leave balance action", details: parsed.error.issues }, { status: 422 });
    }
    try {
      if (parsed.data.action === "accrue") {
        const balances = await accrueLeaveBalances({
          tenantId: ctx.tenantId,
          year: parsed.data.year,
          accruals: parsed.data.accruals,
        });
        return NextResponse.json({ success: true, balances });
      }
      const leave = await applyLeaveDecision({
        tenantId: ctx.tenantId,
        leaveRequestId: parsed.data.leaveRequestId,
        decision: parsed.data.decision,
        actorId: ctx.userId,
        reason: parsed.data.reason,
      });
      return NextResponse.json({ success: true, leave });
    } catch (err: any) {
      if (err instanceof HrAttendanceLeaveError) {
        return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
      }
      throw err;
    }
  },
);

