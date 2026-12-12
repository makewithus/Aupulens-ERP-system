import { NextRequest, NextResponse } from "next/server";
import Workflow, { WORKFLOW_SOURCE, WORKFLOW_STATUS } from "@/models/studio/Workflow";
import { WORKFLOW_TRIGGER_TYPE } from "@/lib/studio/catalog";
import { requireWorkflowSession, workflowErrorResponse } from "@/lib/workflows/http";
import { slugifyWorkflowKey } from "@/lib/workflows/types";

/**
 * PLT-08 / PLT-09: GET/POST /api/v2/workflows — unified workflow registry across Studio,
 * CRM rules, CRM visual builder, Marketplace, and agent suggestions.
 */

export async function GET(req: NextRequest) {
  try {
    const ctx = await requireWorkflowSession();
    if (ctx.error) return ctx.error;

    const status = req.nextUrl.searchParams.get("status");
    const source = req.nextUrl.searchParams.get("source");
    const query: Record<string, unknown> = { tenantId: ctx.tenantId };
    if (status) query.status = status;
    if (source) query.source = source;

    const data = await Workflow.find(query).sort({ updatedAt: -1 }).lean();
    return NextResponse.json({ success: true, data });
  } catch (err) {
    return workflowErrorResponse(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requireWorkflowSession({ requireManage: true });
    if (ctx.error) return ctx.error;

    const body = await req.json();
    const name = String(body.name ?? "").trim();
    if (!name) {
      return NextResponse.json({ success: false, error: "Workflow name is required", code: "VALIDATION_ERROR" }, { status: 422 });
    }

    const triggerInput = body.trigger;
    const eventKey =
      triggerInput && typeof triggerInput === "object" && "event" in triggerInput
        ? String(triggerInput.event || "").trim()
        : body.triggerType === WORKFLOW_TRIGGER_TYPE.EVENT
          ? String(body.eventKey || "").trim()
          : "";
    const triggerType = eventKey ? WORKFLOW_TRIGGER_TYPE.EVENT : WORKFLOW_TRIGGER_TYPE.MANUAL;

    const rawStatus = String(body.status ?? (body.enabled ? WORKFLOW_STATUS.LIVE : WORKFLOW_STATUS.DRAFT));
    const status = Object.values(WORKFLOW_STATUS).includes(rawStatus as any)
      ? (rawStatus as (typeof WORKFLOW_STATUS)[keyof typeof WORKFLOW_STATUS])
      : WORKFLOW_STATUS.DRAFT;
    const enabled = status === WORKFLOW_STATUS.LIVE || body.enabled === true;

    const key = body.key ? String(body.key).trim() : slugifyWorkflowKey(name, Date.now().toString(36));
    const trigger =
      triggerInput && typeof triggerInput === "object"
        ? triggerInput
        : eventKey
          ? { event: eventKey, ...(body.entity ? { entity: String(body.entity) } : {}) }
          : { manual: true as const };

    const wf = await Workflow.create({
      tenantId: ctx.tenantId,
      key,
      name,
      description: body.description ? String(body.description) : undefined,
      entity: body.entity ? String(body.entity) : undefined,
      triggerType,
      eventKey: eventKey || undefined,
      trigger,
      conditions: Array.isArray(body.conditions) ? body.conditions : [],
      ...(body.conditionsJsonLogic !== undefined ? { conditionsJsonLogic: body.conditionsJsonLogic } : {}),
      steps: Array.isArray(body.steps) ? body.steps : [],
      enabled,
      status: enabled && status === WORKFLOW_STATUS.DRAFT ? WORKFLOW_STATUS.LIVE : status,
      source: Object.values(WORKFLOW_SOURCE).includes(body.source) ? body.source : WORKFLOW_SOURCE.STUDIO,
      version: 1,
      createdBy: ctx.userId,
    });

    return NextResponse.json({ success: true, data: wf }, { status: 201 });
  } catch (err) {
    return workflowErrorResponse(err);
  }
}

