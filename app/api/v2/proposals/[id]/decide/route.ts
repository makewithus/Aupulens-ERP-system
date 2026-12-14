import { NextRequest, NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import { decideProposal } from "@/lib/agents/proposals";
import { agentErrorResponse } from "@/lib/agents/http";

/** PLT-10: approve (optionally with edits) or reject an agent proposal; approval runs under the caller's authority. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    const body = await req.json().catch(() => ({}));
    if (body.decision !== "approve" && body.decision !== "reject") {
      return NextResponse.json({ error: "decision must be approve or reject", code: "BAD_REQUEST" }, { status: 400 });
    }
    if (body.edits !== undefined && (typeof body.edits !== "object" || body.edits === null || Array.isArray(body.edits))) {
      return NextResponse.json({ error: "edits must be an object", code: "BAD_REQUEST" }, { status: 400 });
    }
    const reviewMs = typeof body.reviewMs === "number" && Number.isFinite(body.reviewMs) ? body.reviewMs : undefined;
    const rememberPattern = body.rememberPattern === true;
    const result = await decideProposal({ tenantId: ctx.tenantId, proposalId: id, decision: body.decision, actor: ctx.actor, edits: body.decision === "approve" ? body.edits : undefined, reviewMs, rememberPattern });
    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    return agentErrorResponse(err);
  }
}
