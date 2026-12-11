import { NextRequest, NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import { resolveParty } from "@/lib/masters/partyService";
import { mastersErrorResponse } from "@/lib/masters/http";

/**
 * PLT-01 (CM03 p. 5): POST /api/v2/masters/parties/resolve — deterministic + fuzzy party dedupe resolver.
 */
export async function POST(req: NextRequest) {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;

    const body = await req.json();
    const res = await resolveParty(
      {
        tenantId: ctx.tenantId,
        gstin: body?.gstin,
        pan: body?.pan,
        name: body?.name ?? body?.legalName ?? "",
        email: body?.email,
        phone: body?.phone,
        actorUserId: ctx.actor.id,
      },
      { createProposal: body?.createProposal !== false },
    );

    return NextResponse.json({ success: true, ...res });
  } catch (err) {
    return mastersErrorResponse(err);
  }
}

