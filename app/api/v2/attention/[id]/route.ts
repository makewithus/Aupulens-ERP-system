import { NextRequest, NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import { updateInboxItem } from "@/lib/agents/proposals";
import { agentErrorResponse } from "@/lib/agents/http";

/** PLT-10: snooze, close or reopen an inbox item. Proposal items close only by approve/reject. */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    const body = await req.json().catch(() => ({}));
    let action: Parameters<typeof updateInboxItem>[3];
    if (body.op === "snooze") {
      const until = new Date(body.until);
      if (Number.isNaN(until.getTime()) || until <= new Date()) return NextResponse.json({ error: "until must be a future date", code: "BAD_REQUEST" }, { status: 400 });
      action = { op: "snooze", until };
    } else if (body.op === "done" || body.op === "reopen") action = { op: body.op };
    else return NextResponse.json({ error: "op must be snooze, done or reopen", code: "BAD_REQUEST" }, { status: 400 });
    const item = await updateInboxItem(ctx.tenantId, { id: ctx.actor.id, role: ctx.actor.role }, id, action);
    return NextResponse.json({ success: true, item });
  } catch (err) {
    return agentErrorResponse(err);
  }
}
