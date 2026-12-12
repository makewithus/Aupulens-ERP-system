import mongoose from "mongoose";
import { NextRequest, NextResponse } from "next/server";
import WorkflowRun from "@/models/studio/WorkflowRun";
import { requireWorkflowSession, workflowErrorResponse } from "@/lib/workflows/http";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const ctx = await requireWorkflowSession();
    if (ctx.error) return ctx.error;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return NextResponse.json({ success: false, error: "Workflow not found" }, { status: 404 });
    }
    const runs = await WorkflowRun.find({ tenantId: ctx.tenantId, workflowId: id })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    return NextResponse.json({ success: true, data: runs });
  } catch (err) {
    return workflowErrorResponse(err);
  }
}

