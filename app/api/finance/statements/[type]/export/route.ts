import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { StatementRequestError, buildStatement } from "@/lib/accounting/statements/engine";
import { parseStatementQuery, sessionTenant } from "@/lib/accounting/statements/statementHttp";
import { statementToXlsx } from "@/lib/accounting/statements/xlsx";
import { XLSX_MIME } from "@/lib/export/styledWorkbook";

/** ACC-14: GET /api/finance/statements/:type/export?<same query as the statement> → xlsx with formulas (D15.2). */
export async function GET(req: NextRequest, { params }: { params: Promise<{ type: string }> }) {
  try {
    const tenantId = await sessionTenant();
    if (tenantId instanceof NextResponse) return tenantId;
    const request = parseStatementQuery(tenantId, (await params).type, new URL(req.url).searchParams);
    if (request instanceof NextResponse) return request;
    await connectDB();
    const statement = await buildStatement(request);
    // D15.4: every role that reaches /api/finance (finance, admin, master-admin) sees account codes.
    const file = await statementToXlsx(statement, { showCodes: true });
    return new NextResponse(file as BodyInit, {
      headers: {
        "Content-Type": XLSX_MIME,
        "Content-Disposition": `attachment; filename="${request.type}_${request.from}_${request.to}.xlsx"`,
      },
    });
  } catch (error: any) {
    if (error instanceof StatementRequestError) return NextResponse.json({ error: error.message }, { status: 400 });
    console.error("Statement export Error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
