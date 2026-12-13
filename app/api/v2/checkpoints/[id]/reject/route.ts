import { NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import { decideProposal } from "@/lib/agents/proposals";
import { agentErrorResponse } from "@/lib/agents/http";

/** PLT-14 (CM03 p. 19): reject a checkpoint; resets the first-time count for its keys. */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    const result = await decideProposal({ tenantId: ctx.tenantId, proposalId: id, decision: "reject", actor: ctx.actor });
    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    return agentErrorResponse(err);
  }
}
