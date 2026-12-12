import { NextRequest, NextResponse } from "next/server";
import { PlatformApprovalRequest } from "@/models/platform/ApprovalPolicy";
import { requireWorkflowSession, workflowErrorResponse } from "@/lib/workflows/http";

export async function GET(req: NextRequest) {
  try {
    const ctx = await requireWorkflowSession();
    if (ctx.error) return ctx.error;

    const status = req.nextUrl.searchParams.get("status");
    const query: Record<string, unknown> = { tenantId: ctx.tenantId };
    if (status) query.status = status;

    const data = await PlatformApprovalRequest.find(query).sort({ createdAt: -1 }).limit(100).lean();
    return NextResponse.json({ success: true, data });
  } catch (err) {
    return workflowErrorResponse(err);
  }
}

