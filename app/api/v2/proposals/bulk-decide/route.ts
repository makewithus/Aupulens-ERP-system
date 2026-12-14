import { NextRequest, NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import { bulkDecideProposals, type BulkDecideItemInput } from "@/lib/agents/proposals";
import { agentErrorResponse } from "@/lib/agents/http";

/**
 * Batch 6D (`POST /api/v2/proposals/bulk-decide`): decides up to 200 proposals in one call,
 * enforcing per-item SoD, RBAC, and policy caps via `decideProposal`.
 */
export async function POST(req: NextRequest) {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    const body = await req.json().catch(() => ({}));
    const decision = body?.decision === "approve" || body?.decision === "reject" ? body.decision : undefined;
    const ids = Array.isArray(body?.ids) ? body.ids.map(String) : undefined;
    const items = Array.isArray(body?.items) ? (body.items as BulkDecideItemInput[]) : undefined;
    const reviewMs = typeof body?.reviewMs === "number" ? body.reviewMs : typeof body?.humanReviewMs === "number" ? body.humanReviewMs : undefined;

    const result = await bulkDecideProposals({
      tenantId: ctx.tenantId,
      actor: ctx.actor,
      ids,
      decision,
      editsById: body?.editsById && typeof body.editsById === "object" ? body.editsById : undefined,
      items,
      reviewMs,
      rememberPattern: body?.rememberPattern === true,
      applyKeyPrefix: typeof body?.idempotencyKey === "string" ? body.idempotencyKey : undefined,
    });

    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    return agentErrorResponse(err);
  }
}

