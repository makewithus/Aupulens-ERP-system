import { NextRequest, NextResponse } from "next/server";
import { decideAndResumeApproval } from "@/lib/workflows/engine";
import { requireWorkflowSession, workflowErrorResponse } from "@/lib/workflows/http";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const ctx = await requireWorkflowSession();
    if (ctx.error) return ctx.error;

    const body = await req.json();
    const decision = body?.decision === "rejected" ? "rejected" : body?.decision === "approved" ? "approved" : null;
    if (!decision) {
      return NextResponse.json(
        { success: false, error: 'decision must be "approved" or "rejected"', code: "VALIDATION_ERROR" },
        { status: 422 },
      );
    }

    const result = await decideAndResumeApproval({
      tenantId: ctx.tenantId,
      requestId: id,
      userId: ctx.userId,
      userRole: ctx.role,
      decision,
      note: typeof body?.note === "string" ? body.note : undefined,
    });

    return NextResponse.json({ success: true, data: result });
  } catch (err) {
    return workflowErrorResponse(err);
  }
}

