import { NextRequest, NextResponse } from "next/server";
import { availableActions } from "@/lib/kernel";
import { kernelErrorResponse, requireKernelSession } from "@/lib/kernel/http";

/**
 * PLT-06: GET /api/v2/docs/:type/:id/actions — permitted transitions from current state with RBAC + SoD hints.
 */
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ type: string; id: string }> },
) {
  try {
    const { type, id } = await params;
    const ctx = await requireKernelSession(type);
    if (ctx.error) return ctx.error;

    const res = await availableActions(ctx.tenantId, type, id, ctx.actor);
    return NextResponse.json({
      success: true,
      docType: type,
      state: res.state,
      actions: res.actions,
    });
  } catch (err) {
    return kernelErrorResponse(err);
  }
}

