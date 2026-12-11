import { NextRequest, NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import { mergeParties } from "@/lib/masters/partyService";
import { mastersErrorResponse } from "@/lib/masters/http";

/**
 * PLT-01 / P8: Merge duplicate parties cleanly (restricted to admin / master-admin / finance roles).
 */
export async function POST(req: NextRequest) {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;

    if (!["admin", "master-admin", "finance"].includes(ctx.actor.role ?? "")) {
      return NextResponse.json(
        { error: "Forbidden: only admin or finance roles may merge parties.", code: "FORBIDDEN" },
        { status: 403 },
      );
    }

    const body = await req.json();
    if (!body?.survivorId || !body?.duplicateId) {
      return NextResponse.json(
        { error: "survivorId and duplicateId are required", code: "VALIDATION_ERROR" },
        { status: 422 },
      );
    }

    const res = await mergeParties({
      tenantId: ctx.tenantId,
      survivorId: String(body.survivorId),
      duplicateId: String(body.duplicateId),
    });

    return NextResponse.json({ success: true, ...res });
  } catch (err) {
    return mastersErrorResponse(err);
  }
}

