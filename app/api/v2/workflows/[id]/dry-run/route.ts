import mongoose from "mongoose";
import { NextRequest, NextResponse } from "next/server";
import Workflow from "@/models/studio/Workflow";
import { dryRunReplayWorkflow } from "@/lib/workflows/engine";
import { requireWorkflowSession, workflowErrorResponse } from "@/lib/workflows/http";

/**
 * PLT-08 (CM03 pp. 10, 34): POST /api/v2/workflows/:id/dry-run
 * Replays up to the last 20 matching business_events in side-effect-free dry-run mode.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const ctx = await requireWorkflowSession({ requireManage: true });
    if (ctx.error) return ctx.error;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return NextResponse.json({ success: false, error: "Workflow not found" }, { status: 404 });
    }

    const wf = await Workflow.findOne({ _id: id, tenantId: ctx.tenantId }).lean();
    if (!wf) return NextResponse.json({ success: false, error: "Workflow not found" }, { status: 404 });

    let events: Array<{ eventKey?: string; payload: Record<string, unknown> }> | undefined;
    let limit = 20;
    try {
      const body = await req.json();
      if (Array.isArray(body?.events)) events = body.events;
      if (typeof body?.limit === "number" && body.limit > 0) limit = body.limit;
    } catch {
      // Optional body
    }

    const report = await dryRunReplayWorkflow(wf as any, {
      tenantId: ctx.tenantId,
      events,
      limit,
    });
    return NextResponse.json({ success: true, data: report });
  } catch (err) {
    return workflowErrorResponse(err);
  }
}

