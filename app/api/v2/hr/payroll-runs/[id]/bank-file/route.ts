import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { PayrollEngineError } from "@/lib/hr/payrollEngine";
import { exportPayrollBankFile } from "@/lib/hr/statutoryReturns";

/** HR-08: GET /api/v2/hr/payroll-runs/[id]/bank-file?format=csv|json&reveal=0|1 */
export const GET = withApiRoute(
  { roles: ["admin", "finance", "accountant", "hr"] },
  async (req: NextRequest, ctx, routeCtx) => {
    await connectDB();
    const { id } = await (routeCtx as { params: Promise<{ id: string }> }).params;
    const sp = (req.nextUrl ?? new URL(req.url)).searchParams;
    const format = sp.get("format") === "csv" ? "csv" : "json";
    const wantReveal = sp.get("reveal") === "1";
    const canReveal = wantReveal && (ctx.role === "admin" || ctx.role === "finance");

    try {
      const result = await exportPayrollBankFile({
        tenantId: ctx.tenantId,
        runId: id,
        actor: { id: ctx.userId, name: ctx.userName ?? undefined, role: ctx.role },
        revealAccountNumbers: canReveal,
      });

      if (format === "csv") {
        return new NextResponse(result.csv, {
          status: 200,
          headers: {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": `attachment; filename="${result.batchRef}.csv"`,
            "X-Bank-File-Checksum": result.checksum,
          },
        });
      }

      return NextResponse.json({ success: true, ...result });
    } catch (err: any) {
      if (err instanceof PayrollEngineError) {
        return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
      }
      throw err;
    }
  },
);

