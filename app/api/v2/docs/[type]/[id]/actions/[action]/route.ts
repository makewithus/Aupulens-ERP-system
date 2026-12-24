import { NextRequest, NextResponse } from "next/server";
import { transition } from "@/lib/kernel";
import { checkDocTypeModuleEnabled, kernelErrorResponse, readIdempotencyKey, requireKernelSession } from "@/lib/kernel/http";

/**
 * PLT-06: POST /api/v2/docs/:type/:id/actions/:action — idempotent transactional state transition.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ type: string; id: string; action: string }> },
) {
  try {
    const { type, id, action } = await params;
    const ctx = await requireKernelSession(type);
    if (ctx.error) return ctx.error;

    const modErr = await checkDocTypeModuleEnabled(ctx.tenantId, type, id);
    if (modErr) return modErr;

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
      ...(result.notice ? { notice: result.notice } : {}),
    });
  } catch (err) {
    return kernelErrorResponse(err);
  }
}

