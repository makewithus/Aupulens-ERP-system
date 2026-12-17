import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import {
  HrAttendanceLeaveError,
  importAttendancePunches,
  regulariseAttendanceDay,
} from "@/lib/hr/attendanceAndLeave";

const punchImportSchema = z.object({
  punches: z
    .array(
      z.object({
        deviceId: z.string().min(1).default("device-default"),
        employeeId: z.string().optional(),
        employeeCode: z.string().optional(),
        punchedAt: z.string().min(1),
      }),
    )
    .min(1)
    .max(5000),
});

const regulariseSchema = z.object({
  employeeId: z.string().min(1),
  date: z.string().min(1),
  status: z.enum(["present", "absent", "half-day", "on-leave", "holiday", "week-off"]),
  leaveType: z.enum(["casual", "sick", "earned", "unpaid"]).optional(),
  checkIn: z.string().optional(),
  checkOut: z.string().optional(),
  notes: z.string().optional(),
  allowUnlock: z.boolean().optional(),
});

/** HR-07: POST /api/v2/hr/attendance/import — idempotent punch batch import. */
export const POST = withApiRoute(
  { roles: ["admin", "hr", "manager"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const raw = await req.json().catch(() => null);
    const parsed = punchImportSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid punch payload", details: parsed.error.issues }, { status: 422 });
    }
    try {
      const result = await importAttendancePunches({
        tenantId: ctx.tenantId,
        punches: parsed.data.punches,
        actorId: ctx.userId,
      });
      return NextResponse.json({ success: true, ...result });
    } catch (err: any) {
      if (err instanceof HrAttendanceLeaveError) {
        return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
      }
      throw err;
    }
  },
);

/** HR-07: PATCH /api/v2/hr/attendance/import — regularise attendance day (blocked if locked). */
export const PATCH = withApiRoute(
  { roles: ["admin", "hr", "manager"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    const raw = await req.json().catch(() => null);
    const parsed = regulariseSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid regularisation payload", details: parsed.error.issues }, { status: 422 });
    }
    try {
      const attendance = await regulariseAttendanceDay({
        tenantId: ctx.tenantId,
        ...parsed.data,
        allowUnlock: parsed.data.allowUnlock && ctx.role === "admin",
        actorId: ctx.userId,
      });
      return NextResponse.json({ success: true, attendance });
    } catch (err: any) {
      if (err instanceof HrAttendanceLeaveError) {
        return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
      }
      throw err;
    }
  },
);

