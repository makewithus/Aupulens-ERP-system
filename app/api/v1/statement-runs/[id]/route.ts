import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { getStatementRun } from "@/lib/accounting/statements/statementRuns";
import { financeUser, schedule3ErrorResponse } from "@/lib/accounting/statements/v1Http";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await financeUser({ readOnlyAuditor: true });
    if (user instanceof NextResponse) return user;
    await connectDB();
    return NextResponse.json({ success: true, data: await getStatementRun(user.tenantId, (await params).id) });
  } catch (error) {
    return schedule3ErrorResponse(error, "GET /api/v1/statement-runs/[id]");
  }
}
