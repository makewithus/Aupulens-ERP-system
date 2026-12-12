import { NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import { AGENTS } from "@/lib/agents/registry";
import { agentAutonomy } from "@/lib/agents/proposals";
import { agentErrorResponse } from "@/lib/agents/http";

/** PLT-10: the agent registry with each agent's effective autonomy for this tenant. */
export async function GET() {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    const agents = await Promise.all(AGENTS.map(async (a) => ({ ...a, autonomy: await agentAutonomy(ctx.tenantId, a.id) })));
    return NextResponse.json({ success: true, agents });
  } catch (err) {
    return agentErrorResponse(err);
  }
}
