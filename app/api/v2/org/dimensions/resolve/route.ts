import { NextRequest, NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import { resolveDocumentDimensions, resolveEffectiveGstin } from "@/lib/org/dimensions";
import { mastersErrorResponse } from "@/lib/masters/http";

/**
 * PLT-04 (CM03 p. 7): POST /api/v2/org/dimensions/resolve — resolves effective dimensions + GSTIN registration.
 */
export async function POST(req: NextRequest) {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;

    const body = await req.json();
    const orgUnitId = typeof body?.orgUnitId === "string" ? body.orgUnitId : undefined;
    const dimRes = await resolveDocumentDimensions({
      tenantId: ctx.tenantId,
      eventType: typeof body?.eventType === "string" ? body.eventType : "*",
      orgUnitId,
      doc: typeof body?.doc === "object" && body.doc !== null ? body.doc : {},
      explicitDims: typeof body?.explicitDims === "object" && body.explicitDims !== null ? body.explicitDims : {},
    });
    const gstinInfo = orgUnitId ? await resolveEffectiveGstin(ctx.tenantId, orgUnitId) : null;

    return NextResponse.json({
      success: true,
      ...dimRes,
      effectiveRegistration: gstinInfo,
    });
  } catch (err) {
    return mastersErrorResponse(err);
  }
}

