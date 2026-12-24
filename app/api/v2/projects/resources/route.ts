import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { assertProjectsEnabled, ProjectsKernelError } from "@/lib/projects/projectsKernel";
import Employee from "@/models/hr/Employee";
import Timesheet from "@/models/projects/Timesheet";

/** NAV-04 Resources: hours per person over the last 28 days, from their timesheets (rejected ones left out). */
export const GET = withApiRoute(
  { roles: ["admin", "project", "manager", "accountant", "auditor"] },
  async (_req, ctx) => {
    await connectDB();
    try {
      await assertProjectsEnabled(ctx.tenantId);
    } catch (err) {
      if (err instanceof ProjectsKernelError) return NextResponse.json({ success: false, error: err.code, message: err.message }, { status: err.status });
      throw err;
    }
    const since = new Date(Date.now() - 28 * 86_400_000).toISOString().slice(0, 10);
    const rows = await Timesheet.aggregate<{ _id: unknown; hours: number; billableHours: number; projects: unknown[] }>([
      { $match: { tenantId: ctx.tenantId, weekStart: { $gte: since }, state: { $ne: "rejected" } } },
      { $group: { _id: "$employeeId", hours: { $sum: "$totalHours" }, billableHours: { $sum: "$billableHours" }, projects: { $addToSet: "$projectId" } } },
      { $sort: { hours: -1 } },
    ]);
    const people = await Employee.find({ tenantId: ctx.tenantId, _id: { $in: rows.map((r) => r._id) } }).select("firstName lastName").lean<any[]>();
    const name = new Map(people.map((p) => [String(p._id), `${p.firstName} ${p.lastName ?? ""}`.trim()]));
    return NextResponse.json({
      success: true,
      since,
      items: rows.map((r) => ({ _id: String(r._id), name: name.get(String(r._id)) ?? null, hours: r.hours, billableHours: r.billableHours, projects: r.projects.length })),
    });
  },
);
