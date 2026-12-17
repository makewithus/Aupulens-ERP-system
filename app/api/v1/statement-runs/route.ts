import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { generateStatementRun, listStatementRuns } from "@/lib/accounting/statements/statementRuns";
import { financeUser, schedule3ErrorResponse } from "@/lib/accounting/statements/v1Http";

/** §62.5.2: GET lists recent runs; POST { layoutId, from, to, unit?, facts? } generates a DRAFT run (default unit lakhs). */
export async function GET() {
  try {
    const user = await financeUser({ readOnlyAuditor: true });
    if (user instanceof NextResponse) return user;
    await connectDB();
    return NextResponse.json({ success: true, data: await listStatementRuns(user.tenantId) });
  } catch (error) {
    return schedule3ErrorResponse(error, "GET /api/v1/statement-runs");
  }
}

export async function POST(req: NextRequest) {
  try {
    const user = await financeUser();
    if (user instanceof NextResponse) return user;
    const body = await req.json().catch(() => ({}));
    await connectDB();
    const run = await generateStatementRun({ tenantId: user.tenantId, layoutId: body?.layoutId, from: body?.from, to: body?.to, unit: body?.unit, facts: body?.facts, userId: user.userId });
    return NextResponse.json({ success: true, data: run }, { status: 201 });
  } catch (error) {
    return schedule3ErrorResponse(error, "POST /api/v1/statement-runs");
  }
}
