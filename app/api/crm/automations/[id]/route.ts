import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import Workflow, { WORKFLOW_STATUS } from "@/models/studio/Workflow";
import WorkflowRun from "@/models/studio/WorkflowRun";
import CrmAutomationRule from "@/models/crm/AutomationRule";
import { requirePermission } from "@/lib/crm/rbac";
import { crmRuleToUnifiedWorkflowInput, unifiedWorkflowToLegacyRuleDto } from "@/lib/workflows/converters";
import { withWorkflowDeprecationHeaders } from "@/lib/workflows/http";

type RouteProps = { params: Promise<{ id: string }> };

export async function PUT(req: NextRequest, props: RouteProps) {
  const { id } = await props.params;
  const session = await auth();
  if (!session?.user?.tenantId) return NextResponse.json({ success: false }, { status: 401 });

  try {
    requirePermission(session, "manage_workflows");
  } catch (err: any) {
    return NextResponse.json({ success: false, message: err.message }, { status: 403 });
  }

  await dbConnect();
  const body = await req.json();
  delete body.createdBy;

  const existingWf = await Workflow.findOne({
    tenantId: session.user.tenantId,
    $or: [{ _id: id }, { "legacyRef.id": id }],
  });

  if (existingWf) {
    if (body.name || body.trigger || body.entity || body.conditions || body.actions) {
      const converted = crmRuleToUnifiedWorkflowInput(
        {
          ...unifiedWorkflowToLegacyRuleDto(existingWf.toObject()),
          ...body,
        },
        { source: existingWf.source === "crm_builder" ? "crm_builder" : "crm_rule" },
      );
      existingWf.name = converted.name;
      existingWf.entity = converted.entity;
      existingWf.triggerType = converted.triggerType;
      existingWf.eventKey = converted.eventKey;
      existingWf.trigger = converted.trigger;
      existingWf.conditions = converted.conditions;
      existingWf.conditionsJsonLogic = converted.conditionsJsonLogic;
      existingWf.steps = converted.steps;
      existingWf.version += 1;
    }
    if (typeof body.enabled === "boolean") {
      existingWf.enabled = body.enabled;
      existingWf.status = body.enabled ? WORKFLOW_STATUS.LIVE : WORKFLOW_STATUS.PAUSED;
    }
    await existingWf.save();
    return withWorkflowDeprecationHeaders(
      NextResponse.json({ success: true, data: unifiedWorkflowToLegacyRuleDto(existingWf.toObject()) }),
      String(existingWf._id),
    );
  }

  const rule = await CrmAutomationRule.findOneAndUpdate(
    { _id: id, tenantId: session.user.tenantId },
    { $set: body },
    { new: true },
  );

  return withWorkflowDeprecationHeaders(NextResponse.json({ success: true, data: rule }));
}

export async function DELETE(_req: NextRequest, props: RouteProps) {
  const { id } = await props.params;
  const session = await auth();
  if (!session?.user?.tenantId) return NextResponse.json({ success: false }, { status: 401 });

  try {
    requirePermission(session, "manage_workflows");
  } catch (err: any) {
    return NextResponse.json({ success: false, message: err.message }, { status: 403 });
  }

  await dbConnect();
  const wf = await Workflow.findOne({
    tenantId: session.user.tenantId,
    $or: [{ _id: id }, { "legacyRef.id": id }],
  });
  if (wf) {
    await WorkflowRun.deleteMany({ tenantId: session.user.tenantId, workflowId: wf._id });
    await wf.deleteOne();
  }
  await CrmAutomationRule.deleteOne({ _id: id, tenantId: session.user.tenantId });

  return withWorkflowDeprecationHeaders(NextResponse.json({ success: true }));
}
