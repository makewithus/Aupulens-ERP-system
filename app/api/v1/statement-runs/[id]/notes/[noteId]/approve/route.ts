import { NextRequest, NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { approveRunNote } from "@/lib/accounting/statements/statementRuns";
import { financeUser, schedule3ErrorResponse } from "@/lib/accounting/statements/v1Http";

/** S3-V-015: a person (signed-in finance/admin user) approves one required disclosure of a DRAFT run; never an agent. */
export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string; noteId: string }> }) {
  try {
    const user = await financeUser();
    if (user instanceof NextResponse) return user;
    const { id, noteId } = await params;
    await connectDB();
    return NextResponse.json({ success: true, data: await approveRunNote({ tenantId: user.tenantId, runId: id, noteId: decodeURIComponent(noteId), userId: user.userId }) });
  } catch (error) {
    return schedule3ErrorResponse(error, "POST /api/v1/statement-runs/[id]/notes/[noteId]/approve");
  }
}
