import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { StatementRequestError, buildStatement } from "@/lib/accounting/statements/engine";
import { parseStatementQuery, sessionTenant } from "@/lib/accounting/statements/statementHttp";

/**
 * ACC-12 (PRD §66.5): GET /api/finance/statements/:type?from&to&columns=month&compare=prior_year&breakdown=department
 * :type = pl | bs | cf | tb. Dimension filters: ?department=<id>&project=<id>… Drill-down is ACC-13.
 * Role and module gates come from middleware (/api/finance).
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ type: string }> }) {
  try {
    const tenantId = await sessionTenant();
    if (tenantId instanceof NextResponse) return tenantId;
    const request = parseStatementQuery(tenantId, (await params).type, new URL(req.url).searchParams);
    if (request instanceof NextResponse) return request;
    await connectDB();
    return NextResponse.json(await buildStatement(request));
  } catch (error: any) {
    if (error instanceof StatementRequestError) return NextResponse.json({ error: error.message }, { status: 400 });
    console.error("Statement GET Error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
