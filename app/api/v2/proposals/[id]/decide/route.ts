import { NextResponse } from "next/server";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { decideProposal } from "@/lib/agents/proposals";
import { agentErrorResponse } from "@/lib/agents/http";

/** PLT-10: approve (optionally with edits) or reject an agent proposal; approval runs under the caller's authority. */
export const POST = withApiRoute<{ id: string }>({}, async (req, ctx, { params }) => {
  try {
    const { id } = await params;
    const body = await req.json().catch(() => ({}));
    if (body.decision !== "approve" && body.decision !== "reject") {
      return NextResponse.json({ error: "decision must be approve or reject", code: "BAD_REQUEST" }, { status: 400 });
    }
    if (body.edits !== undefined && (typeof body.edits !== "object" || body.edits === null || Array.isArray(body.edits))) {
      return NextResponse.json({ error: "edits must be an object", code: "BAD_REQUEST" }, { status: 400 });
    }
    const reviewMs = typeof body.reviewMs === "number" && Number.isFinite(body.reviewMs) ? body.reviewMs : undefined;
    const rememberPattern = body.rememberPattern === true;
    const actor = {
      kind: "user" as const,
      id: ctx.userId,
      role: ctx.role,
      ...(ctx.userName ? { name: ctx.userName } : {}),
      permissions: Array.isArray(ctx.permissions) ? ctx.permissions : [],
    };
    const result = await decideProposal({
      tenantId: ctx.tenantId,
      proposalId: id,
      decision: body.decision,
      actor,
      edits: body.decision === "approve" ? body.edits : undefined,
      reviewMs,
      rememberPattern,
    });
    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    return agentErrorResponse(err);
  }
});
