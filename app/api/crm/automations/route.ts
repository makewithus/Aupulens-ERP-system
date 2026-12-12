import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import Workflow, { WORKFLOW_SOURCE } from "@/models/studio/Workflow";
import CrmAutomationRule from "@/models/crm/AutomationRule";
import { requirePermission } from "@/lib/crm/rbac";
import {
  compileGraphToUnifiedWorkflow,
  crmRuleToUnifiedWorkflowInput,
  unifiedWorkflowToLegacyRuleDto,
} from "@/lib/workflows/converters";
import { withWorkflowDeprecationHeaders } from "@/lib/workflows/http";

/**
 * PLT-09: CRM Automation rules API now reads/writes the unified `Workflow` collection
 * (`source: "crm_rule" | "crm_builder"`) while preserving legacy DTO compatibility.
 */
export async function GET() {
  const session = await auth();
  if (!session?.user?.tenantId) return NextResponse.json({ success: false }, { status: 401 });

  try {
    requirePermission(session, "manage_workflows");
  } catch (err: any) {
    return NextResponse.json({ success: false, message: err.message }, { status: 403 });
  }

  await dbConnect();
  const [unified, legacy] = await Promise.all([
    Workflow.find({
      tenantId: session.user.tenantId,
      source: { $in: [WORKFLOW_SOURCE.CRM_RULE, WORKFLOW_SOURCE.CRM_BUILDER] },
    })
      .sort({ createdAt: -1 })
      .lean(),
    CrmAutomationRule.find({ tenantId: session.user.tenantId }).lean(),
  ]);

  const migratedLegacyIds = new Set(
    unified.map((w: any) => w.legacyRef?.id).filter((v): v is string => Boolean(v)),
  );
  const unifiedDtos = unified.map((w) => unifiedWorkflowToLegacyRuleDto(w));
  const legacyPending = legacy
    .filter((r) => !migratedLegacyIds.has(String(r._id)))
    .map((r) => ({ ...r, source: "legacy_crm_rule" }));

  return withWorkflowDeprecationHeaders(
    NextResponse.json({ success: true, data: [...unifiedDtos, ...legacyPending] }),
  );
}

export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.tenantId) return NextResponse.json({ success: false }, { status: 401 });

  try {
    requirePermission(session, "manage_workflows");
  } catch (err: any) {
    return NextResponse.json({ success: false, message: err.message }, { status: 403 });
  }

  await dbConnect();
  const body = await req.json();

  let unifiedSpec: Record<string, any>;
  if (Array.isArray(body.nodes)) {
    const compiled = compileGraphToUnifiedWorkflow(String(body.name ?? ""), body.nodes);
    if (!("workflow" in compiled)) {
      return NextResponse.json({ success: false, message: (compiled as { error: string }).error }, { status: 400 });
    }
    unifiedSpec = {
      ...compiled.workflow,
      tenantId: session.user.tenantId,
      createdBy: session.user.id,
      ...(typeof body.enabled === "boolean"
        ? { enabled: body.enabled, status: body.enabled ? "live" : "paused" }
        : {}),
    };
  } else {
    const source = body.source === WORKFLOW_SOURCE.CRM_BUILDER ? WORKFLOW_SOURCE.CRM_BUILDER : WORKFLOW_SOURCE.CRM_RULE;
    unifiedSpec = crmRuleToUnifiedWorkflowInput(body, {
      source,
      tenantId: session.user.tenantId,
      createdBy: session.user.id,
    });
  }

  const wf = await Workflow.create(unifiedSpec);
  return withWorkflowDeprecationHeaders(
    NextResponse.json({ success: true, data: unifiedWorkflowToLegacyRuleDto(wf.toObject()) }, { status: 201 }),
    String(wf._id),
  );
}
