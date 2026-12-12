import mongoose from "mongoose";
import { NextRequest, NextResponse } from "next/server";
import Workflow from "@/models/studio/Workflow";
import { executeUnifiedWorkflow } from "@/lib/workflows/engine";
import { requireWorkflowSession, workflowErrorResponse } from "@/lib/workflows/http";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const ctx = await requireWorkflowSession({ requireManage: true });
    if (ctx.error) return ctx.error;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return NextResponse.json({ success: false, error: "Workflow not found" }, { status: 404 });
    }

    const wf = await Workflow.findOne({ _id: id, tenantId: ctx.tenantId });
    if (!wf) return NextResponse.json({ success: false, error: "Workflow not found" }, { status: 404 });

    let payload: Record<string, unknown> = {};
    try {
      const body = await req.json();
      if (body && typeof body.payload === "object" && body.payload) payload = body.payload;
    } catch {
      // Optional body
    }

    const data = await executeUnifiedWorkflow(wf, {
      payload,
      trigger: "manual",
      userId: ctx.userId,
      executionMode: "live",
    });

    return NextResponse.json({ success: true, data });
  } catch (err) {
    return workflowErrorResponse(err);
  }
}

