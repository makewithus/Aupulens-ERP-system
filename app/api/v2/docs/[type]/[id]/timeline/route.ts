import { NextRequest, NextResponse } from "next/server";
import { getDocumentTimeline } from "@/lib/kernel";
import { kernelErrorResponse, requireKernelSession } from "@/lib/kernel/http";

/**
 * PLT-06: GET /api/v2/docs/:type/:id/timeline — immutable doc_audits entries linked with business_events outbox rows.
 */
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ type: string; id: string }> },
) {
  try {
    const { type, id } = await params;
    const ctx = await requireKernelSession(type);
    if (ctx.error) return ctx.error;

    const timeline = await getDocumentTimeline(ctx.tenantId, type, id);
    return NextResponse.json({
      success: true,
      docType: type,
      doc: timeline.doc,
      audits: timeline.audits,
      events: timeline.events,
    });
  } catch (err) {
    return kernelErrorResponse(err);
  }
}

