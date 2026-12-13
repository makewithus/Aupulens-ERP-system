import { NextRequest, NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import { decideProposal } from "@/lib/agents/proposals";
import { agentErrorResponse } from "@/lib/agents/http";

/** PLT-14 (CM03 p. 19): apply a checkpoint {edits?, idempotencyKey}; SoD, the preview check and the kernel call run in one transaction. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    const body = await req.json().catch(() => ({}));
    if (typeof body.idempotencyKey !== "string" || !body.idempotencyKey.trim()) {
      return NextResponse.json({ error: "idempotencyKey is required", code: "IDEMPOTENCY_KEY_REQUIRED" }, { status: 400 });
    }
    if (body.edits !== undefined && (typeof body.edits !== "object" || body.edits === null || Array.isArray(body.edits))) {
      return NextResponse.json({ error: "edits must be an object", code: "BAD_REQUEST" }, { status: 400 });
    }
    const result = await decideProposal({ tenantId: ctx.tenantId, proposalId: id, decision: "approve", actor: ctx.actor, edits: body.edits, applyKey: body.idempotencyKey });
    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    return agentErrorResponse(err);
  }
}
