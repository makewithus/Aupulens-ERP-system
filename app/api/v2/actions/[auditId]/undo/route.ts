import { NextRequest, NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import { undoAction } from "@/lib/agents/autonomy";
import { agentErrorResponse } from "@/lib/agents/http";

/** PLT-14 (CM03 p. 19): undo an autonomous action inside the 7-day window {reasonCode, note?}. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ auditId: string }> }) {
  try {
    const { auditId } = await params;
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    const body = await req.json().catch(() => ({}));
    if (typeof body.reasonCode !== "string" || !body.reasonCode.trim()) {
      return NextResponse.json({ error: "reasonCode is required", code: "BAD_REQUEST" }, { status: 400 });
    }
    const result = await undoAction({ tenantId: ctx.tenantId, auditId, actor: ctx.actor, reasonCode: body.reasonCode, note: typeof body.note === "string" ? body.note.slice(0, 1000) : undefined });
    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    return agentErrorResponse(err);
  }
}
