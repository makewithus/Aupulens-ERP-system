import { NextRequest, NextResponse } from "next/server";
import PlatformApprovalPolicy from "@/models/platform/ApprovalPolicy";
import { requireWorkflowSession, workflowErrorResponse } from "@/lib/workflows/http";

export async function GET() {
  try {
    const ctx = await requireWorkflowSession();
    if (ctx.error) return ctx.error;

    const policies = await PlatformApprovalPolicy.find({ tenantId: ctx.tenantId })
      .sort({ updatedAt: -1 })
      .lean();
    return NextResponse.json({ success: true, data: policies });
  } catch (err) {
    return workflowErrorResponse(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requireWorkflowSession({ requireManage: true });
    if (ctx.error) return ctx.error;

    const body = await req.json();
    const key = String(body.key ?? "").trim();
    const name = String(body.name ?? key).trim();
    const levels = Array.isArray(body.levels) ? body.levels : [];

    if (!key) {
      return NextResponse.json({ success: false, error: "Policy key is required", code: "VALIDATION_ERROR" }, { status: 422 });
    }
    if (levels.length === 0) {
      return NextResponse.json({ success: false, error: "At least one approval level is required", code: "VALIDATION_ERROR" }, { status: 422 });
    }

    const updated = await PlatformApprovalPolicy.findOneAndUpdate(
      { tenantId: ctx.tenantId, key },
      {
        $set: {
          name,
          ...(body.docType ? { docType: String(body.docType) } : {}),
          ...(body.description ? { description: String(body.description) } : {}),
          levels,
          ...(typeof body.slaHours === "number" ? { slaHours: body.slaHours } : {}),
          ...(body.escalateTo ? { escalateTo: body.escalateTo } : {}),
          enabled: body.enabled !== false,
        },
        $inc: { version: 1 },
        $setOnInsert: { tenantId: ctx.tenantId, key, createdBy: ctx.userId },
      },
      { upsert: true, new: true },
    );

    return NextResponse.json({ success: true, data: updated }, { status: 201 });
  } catch (err) {
    return workflowErrorResponse(err);
  }
}

