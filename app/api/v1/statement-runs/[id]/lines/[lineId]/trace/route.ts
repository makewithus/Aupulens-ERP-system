import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { traceStatementLine } from "@/lib/accounting/statements/statementRuns";
import { financeUser, schedule3ErrorResponse } from "@/lib/accounting/statements/v1Http";

/** §62.5.2: drill from a run line to its operands or accounts (with account ledger links). */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string; lineId: string }> }) {
  try {
    const user = await financeUser({ readOnlyAuditor: true });
    if (user instanceof NextResponse) return user;
    const { id, lineId } = await params;
    await connectDB();
    return NextResponse.json({ success: true, data: await traceStatementLine(user.tenantId, id, decodeURIComponent(lineId)) });
  } catch (error) {
    return schedule3ErrorResponse(error, "GET /api/v1/statement-runs/[id]/lines/[lineId]/trace");
  }
}
