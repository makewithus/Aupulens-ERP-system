import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { finalizeStatementRun } from "@/lib/accounting/statements/statementRuns";
import { financeUser, schedule3ErrorResponse } from "@/lib/accounting/statements/v1Http";

/** FINAL only by a person (signed-in finance/admin user), never by an agent (§62.5.5 stmt.generate). */
export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await financeUser();
    if (user instanceof NextResponse) return user;
    await connectDB();
    return NextResponse.json({ success: true, data: await finalizeStatementRun({ tenantId: user.tenantId, runId: (await params).id, userId: user.userId }) });
  } catch (error) {
    return schedule3ErrorResponse(error, "POST /api/v1/statement-runs/[id]/finalize");
  }
}
