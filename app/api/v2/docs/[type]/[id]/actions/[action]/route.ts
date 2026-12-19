import { NextRequest, NextResponse } from "next/server";
import { transition } from "@/lib/kernel";
import { kernelErrorResponse, readIdempotencyKey, requireKernelSession } from "@/lib/kernel/http";
import { isKernelModuleEnabled } from "@/lib/platform/featureFlags";

/**
 * PLT-06: POST /api/v2/docs/:type/:id/actions/:action — idempotent transactional state transition.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ type: string; id: string; action: string }> },
) {
  try {
    const { type, id, action } = await params;
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;

    if (type === "inventory.transfer" && !(await isKernelModuleEnabled(ctx.tenantId, "inventory"))) {
      return NextResponse.json(
        { error: "Module inventory is not enabled for this tenant", code: "MODULE_DISABLED" },
        { status: 403 },
      );
    }

    const idempotencyKey = readIdempotencyKey(req);
    let body: Record<string, unknown> = {};
    try {
      const text = await req.text();
      if (text.trim()) body = JSON.parse(text);
    } catch {
      return NextResponse.json({ error: "Invalid JSON request body", code: "VALIDATION_ERROR" }, { status: 422 });
    }

    const result = await transition({
      tenantId: ctx.tenantId,
      docType: type,
      docId: id,
      action,
      actor: ctx.actor,
      idempotencyKey,
      payload: typeof body.payload === "object" && body.payload !== null ? (body.payload as Record<string, unknown>) : undefined,
      reason: typeof body.reason === "string" ? body.reason : undefined,
      proposalId: typeof body.proposalId === "string" ? body.proposalId : undefined,
    });

    return NextResponse.json({
      success: true,
      docType: type,
      action,
      doc: result.doc,
      audit: result.audit,
      eventIds: result.eventIds,
      deduped: result.deduped,
    });
  } catch (err) {
    return kernelErrorResponse(err);
  }
}

