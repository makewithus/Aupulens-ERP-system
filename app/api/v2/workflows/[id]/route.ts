import mongoose from "mongoose";
import { NextRequest, NextResponse } from "next/server";
import Workflow, { WORKFLOW_STATUS } from "@/models/studio/Workflow";
import WorkflowRun from "@/models/studio/WorkflowRun";
import { WORKFLOW_TRIGGER_TYPE } from "@/lib/studio/catalog";
import { requireWorkflowSession, workflowErrorResponse } from "@/lib/workflows/http";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const ctx = await requireWorkflowSession();
    if (ctx.error) return ctx.error;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return NextResponse.json({ success: false, error: "Workflow not found" }, { status: 404 });
    }
    const wf = await Workflow.findOne({ _id: id, tenantId: ctx.tenantId }).lean();
    if (!wf) return NextResponse.json({ success: false, error: "Workflow not found" }, { status: 404 });
    return NextResponse.json({ success: true, data: wf });
  } catch (err) {
    return workflowErrorResponse(err);
  }
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const ctx = await requireWorkflowSession({ requireManage: true });
    if (ctx.error) return ctx.error;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return NextResponse.json({ success: false, error: "Workflow not found" }, { status: 404 });
    }

    const wf = await Workflow.findOne({ _id: id, tenantId: ctx.tenantId });
    if (!wf) return NextResponse.json({ success: false, error: "Workflow not found" }, { status: 404 });

    const body = await req.json();
    let changedDef = false;

    if (typeof body.name === "string" && body.name.trim()) {
      wf.name = body.name.trim();
      changedDef = true;
    }
    if (typeof body.description === "string") {
      wf.description = body.description;
      changedDef = true;
    }
    if (typeof body.entity === "string") {
      wf.entity = body.entity;
      changedDef = true;
    }
    if (body.trigger && typeof body.trigger === "object") {
      wf.trigger = body.trigger;
      const ev = "event" in body.trigger ? String(body.trigger.event || "").trim() : "";
      wf.triggerType = ev ? WORKFLOW_TRIGGER_TYPE.EVENT : WORKFLOW_TRIGGER_TYPE.MANUAL;
      wf.eventKey = ev || undefined;
      changedDef = true;
    }
    if (Array.isArray(body.conditions)) {
      wf.conditions = body.conditions;
      changedDef = true;
    }
    if (body.conditionsJsonLogic !== undefined) {
      wf.conditionsJsonLogic = body.conditionsJsonLogic;
      changedDef = true;
    }
    if (Array.isArray(body.steps)) {
      wf.steps = body.steps;
      changedDef = true;
    }
    if (typeof body.status === "string" && Object.values(WORKFLOW_STATUS).includes(body.status as any)) {
      wf.status = body.status as any;
      wf.enabled = body.status === WORKFLOW_STATUS.LIVE;
    } else if (typeof body.enabled === "boolean") {
      wf.enabled = body.enabled;
      wf.status = body.enabled ? WORKFLOW_STATUS.LIVE : WORKFLOW_STATUS.PAUSED;
    }

    if (changedDef) wf.version += 1;
    await wf.save();

    return NextResponse.json({ success: true, data: wf });
  } catch (err) {
    return workflowErrorResponse(err);
  }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const ctx = await requireWorkflowSession({ requireManage: true });
    if (ctx.error) return ctx.error;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return NextResponse.json({ success: false, error: "Workflow not found" }, { status: 404 });
    }
    const wf = await Workflow.findOne({ _id: id, tenantId: ctx.tenantId });
    if (!wf) return NextResponse.json({ success: false, error: "Workflow not found" }, { status: 404 });
    await WorkflowRun.deleteMany({ tenantId: ctx.tenantId, workflowId: wf._id });
    await wf.deleteOne();
    return NextResponse.json({ success: true });
  } catch (err) {
    return workflowErrorResponse(err);
  }
}

