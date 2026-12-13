import { NextRequest, NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import { listInbox, type InboxState } from "@/lib/agents/proposals";
import { agentErrorResponse } from "@/lib/agents/http";

/** PLT-14 Today queue (CM03 p. 19): proposals waiting for a person, ranked by value then due date. */
export async function GET(req: NextRequest) {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    const q = req.nextUrl.searchParams;
    const status = q.get("status") ?? "pending";
    const state: InboxState | null = status === "pending" ? "open" : status === "done" ? "done" : status === "snoozed" ? "snoozed" : null;
    if (!state) return NextResponse.json({ error: "status must be pending, snoozed or done", code: "BAD_REQUEST" }, { status: 400 });
    const items = await listInbox(ctx.tenantId, { id: ctx.actor.id, role: ctx.actor.role }, { kind: "proposal", state, module: q.get("module") || undefined, limit: 200 });
    const due = (i: Record<string, any>) => (i.due ? new Date(i.due).getTime() : Infinity);
    items.sort((a, b) => (b.amountMinor ?? 0) - (a.amountMinor ?? 0) || due(a) - due(b));
    return NextResponse.json({ success: true, checkpoints: items });
  } catch (err) {
    return agentErrorResponse(err);
  }
}
