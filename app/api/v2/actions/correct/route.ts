import { NextRequest, NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import { canSeeModule } from "@/lib/agents/proposals";
import { proposeJournalCorrection } from "@/lib/agents/corrections";
import { agentErrorResponse } from "@/lib/agents/http";

/** W7 / X-08 / GT-F: propose an immutable journal reversal + replacement entry without deleting posted rows. */
export async function POST(req: NextRequest) {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    if (!canSeeModule(ctx.actor.role, "finance")) {
      return NextResponse.json({ error: "Forbidden for your role", code: "FORBIDDEN" }, { status: 403 });
    }
    const body = await req.json().catch(() => ({}));
    if (typeof body.journalId !== "string" || typeof body.instruction !== "string") {
      return NextResponse.json({ error: "journalId and instruction are required", code: "BAD_REQUEST" }, { status: 400 });
    }
    const result = await proposeJournalCorrection(ctx.tenantId, ctx.actor, {
      journalId: body.journalId,
      instruction: body.instruction,
      replacementAccountId: typeof body.replacementAccountId === "string" ? body.replacementAccountId : undefined,
      replacementRef: typeof body.replacementRef === "string" ? body.replacementRef : undefined,
    });
    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    return agentErrorResponse(err);
  }
}
