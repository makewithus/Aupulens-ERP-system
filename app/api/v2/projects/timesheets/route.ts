import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import Employee from "@/models/hr/Employee";
import Project from "@/models/shared/Project";
import Timesheet from "@/models/projects/Timesheet";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { assertProjectsEnabled, ProjectsKernelError, resolveEmployeeHourlyRateMinor } from "@/lib/projects/projectsKernel";
import { getNextSequenceAtLeast } from "@/lib/sales/invoiceNumbering";

/** PRJ-02: GET /api/v2/projects/timesheets */
export const GET = withApiRoute(
  { roles: ["admin", "project", "hr", "manager", "accountant"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    try {
      await assertProjectsEnabled(ctx.tenantId);
    } catch (err) {
      if (err instanceof ProjectsKernelError) return NextResponse.json({ success: false, error: err.code, message: err.message }, { status: err.status });
      throw err;
    }
    const sp = (req.nextUrl ?? new URL(req.url)).searchParams;
    const query: Record<string, unknown> = { tenantId: ctx.tenantId };
    if (sp.get("projectId")) query.projectId = sp.get("projectId");
    const items = await Timesheet.find(query).sort({ createdAt: -1 }).limit(100).lean<any[]>();
    const [people, projects] = await Promise.all([
      Employee.find({ tenantId: ctx.tenantId, _id: { $in: items.map((t) => t.employeeId) } }).select("firstName lastName").lean<any[]>(),
      Project.find({ tenantId: ctx.tenantId, _id: { $in: items.map((t) => t.projectId) } }).select("name").lean<any[]>(),
    ]);
    const person = new Map(people.map((p) => [String(p._id), `${p.firstName} ${p.lastName ?? ""}`.trim()]));
    const project = new Map(projects.map((p) => [String(p._id), p.name]));
    return NextResponse.json({
      success: true,
      items: items.map((t) => ({ ...t, employeeName: person.get(String(t.employeeId)) ?? null, projectName: project.get(String(t.projectId)) ?? null })),
    });
  },
);

/** PRJ-02: POST /api/v2/projects/timesheets — Log weekly hours & compute cost rate from employee Payslip. */
export const POST = withApiRoute(
  { roles: ["admin", "project", "hr", "manager"] },
  async (req: NextRequest, ctx) => {
    await connectDB();
    try {
      await assertProjectsEnabled(ctx.tenantId);
    } catch (err) {
      if (err instanceof ProjectsKernelError) return NextResponse.json({ success: false, error: err.code, message: err.message }, { status: err.status });
      throw err;
    }
    const body = await req.json().catch(() => ({}));
    if (!body?.employeeId || !body?.projectId || !body?.weekStart || !Array.isArray(body?.entries)) {
      return NextResponse.json(
        { success: false, error: "MISSING_FIELDS", message: "employeeId, projectId, weekStart, and entries are required." },
        { status: 400 },
      );
    }
    let costRateMinor: number;
    try {
      // Never accept client-supplied hourlyRateMinor; derive strictly from payroll/compensation.
      costRateMinor = await resolveEmployeeHourlyRateMinor(ctx.tenantId, String(body.employeeId));
    } catch (err) {
      if (err instanceof ProjectsKernelError) return NextResponse.json({ success: false, error: err.code, message: err.message }, { status: err.status });
      throw err;
    }
    let totalHours = 0;
    let billableHours = 0;
    let totalCostMinor = 0;
    const entries = body.entries.map((e: any) => {
      const hrs = Math.max(0, Number(e.hours || 0));
      const costMinor = Math.round(hrs * costRateMinor);
      totalHours += hrs;
      if (e.billable !== false) billableHours += hrs;
      totalCostMinor += costMinor;
      return {
        workDate: new Date(e.workDate || body.weekStart),
        hours: hrs,
        billable: e.billable !== false,
        costRateMinor,
        costMinor,
        notes: e.notes,
      };
    });
    const seq = await getNextSequenceAtLeast(ctx.tenantId, "projects_timesheet", 1);
    const ts = await Timesheet.create({
      tenantId: ctx.tenantId,
      timesheetNumber: `TS-${String(seq).padStart(5, "0")}`,
      employeeId: body.employeeId,
      projectId: body.projectId,
      ...(body.taskId ? { taskId: body.taskId } : {}),
      weekStart: String(body.weekStart),
      entries,
      totalHours,
      billableHours,
      costRateMinor,
      totalCostMinor,
      state: body.submit ? "submitted" : "draft",
    });
    return NextResponse.json({ success: true, timesheet: ts }, { status: 201 });
  },
);

