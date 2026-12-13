import { NextResponse } from "next/server";
import { hasPermission } from "@/lib/platform/access/permissions";
import { requireKernelSession } from "@/lib/kernel/http";
import { approveMinedRule } from "@/lib/agents/ruleMiner";
import { agentErrorResponse } from "@/lib/agents/http";

/** PLT-14 (CM03 p. 19): approve a mined rule; it then runs in P5 without a model. Admin only. */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    if (!hasPermission(ctx.actor, "finance.rules.edit")) return NextResponse.json({ error: "Forbidden", code: "FORBIDDEN" }, { status: 403 });
    return NextResponse.json({ success: true, workflow: await approveMinedRule(ctx.tenantId, id, ctx.actor) });
  } catch (err) {
    return agentErrorResponse(err);
  }
}
