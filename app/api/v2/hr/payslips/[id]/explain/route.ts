import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { explainPayslip, PayrollEngineError } from "@/lib/hr/payrollEngine";

/** HR-05: GET /api/v2/hr/payslips/[id]/explain — line-by-line formulas, inputs, and scheme versions. */
export const GET = withApiRoute(
  { roles: ["admin", "accountant", "auditor", "hr", "finance", "manager", "employee"] },
  async (_req: NextRequest, ctx, routeCtx) => {
    await connectDB();
    const { id } = await (routeCtx as { params: Promise<{ id: string }> }).params;
    try {
      const explanation = await explainPayslip(ctx.tenantId, id);
      const canReadAllPayroll = ["master-admin", "admin", "hr", "finance"].includes(ctx.role);
      if (!canReadAllPayroll) {
        // Non-payroll roles (employee, manager, accountant, auditor) may only view their own payslip explanation.
        const Employee = (await import("@/models/hr/Employee")).default;
        const ownEmp = await Employee.findOne({ tenantId: ctx.tenantId, userId: ctx.userId }, "_id").lean<any>();
        if (!ownEmp || String(ownEmp._id) !== String(explanation.employee?._id ?? explanation.employee)) {
          return NextResponse.json({ error: "Forbidden", code: "FORBIDDEN" }, { status: 403 });
        }
      }
      return NextResponse.json({ success: true, explanation });
    } catch (err: any) {
      if (err instanceof PayrollEngineError) {
        return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
      }
      throw err;
    }
  },
);

