import { NextRequest, NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import { agentActivity } from "@/lib/agents/autonomy";
import { canSeeModule } from "@/lib/agents/proposals";
import { getAgent } from "@/lib/agents/registry";
import { agentErrorResponse } from "@/lib/agents/http";

/** PLT-14 (CM03 p. 19): what an agent did, for the daily digest and the record timeline. Defaults to yesterday (IST). */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    const agent = getAgent(id);
    if (!agent) return NextResponse.json({ error: "Unknown agent", code: "AGENT_UNKNOWN" }, { status: 404 });
    if (!["admin", "master-admin"].includes(ctx.actor.role ?? "") && !canSeeModule(ctx.actor.role, agent.module)) {
      return NextResponse.json({ error: "Forbidden", code: "FORBIDDEN" }, { status: 403 });
    }
    const date = (k: string) => {
      const v = req.nextUrl.searchParams.get(k);
      if (!v) return undefined;
      const d = new Date(v);
      return Number.isNaN(d.getTime()) ? null : d;
    };
    const from = date("from");
    const to = date("to");
    if (from === null || to === null) return NextResponse.json({ error: "from/to must be dates", code: "BAD_REQUEST" }, { status: 400 });
    return NextResponse.json({ success: true, ...(await agentActivity(ctx.tenantId, id, from, to)) });
  } catch (err) {
    return agentErrorResponse(err);
  }
}
