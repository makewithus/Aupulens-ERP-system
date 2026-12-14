import { NextRequest, NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import { canSeeModule } from "@/lib/agents/proposals";
import { recordTransactionIntent, RecordBoxError } from "@/lib/agents/recordBox";
import { agentErrorResponse } from "@/lib/agents/http";

/** AGT-05 / EXP-AT-002 / X-03: parse a sentence into a balanced entry or checkpoint proposal. */
export async function POST(req: NextRequest) {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    if (!canSeeModule(ctx.actor.role, "finance")) {
      return NextResponse.json({ error: "Forbidden for your role", code: "FORBIDDEN" }, { status: 403 });
    }
    const body = await req.json().catch(() => ({}));
    if (typeof body.text !== "string" || !body.text.trim()) {
      return NextResponse.json({ error: "text is required", code: "BAD_REQUEST" }, { status: 400 });
    }
    const mode = body.mode === "submit" ? "submit" : "preview";
    const result = await recordTransactionIntent(ctx.tenantId, ctx.actor, {
      text: body.text,
      amountMinor: typeof body.amountMinor === "number" ? body.amountMinor : undefined,
      counterparty: typeof body.counterparty === "string" ? body.counterparty : undefined,
      category: typeof body.category === "string" ? body.category : undefined,
      date: typeof body.date === "string" ? body.date : undefined,
      mode,
      idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : undefined,
    });
    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    if (err instanceof RecordBoxError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    return agentErrorResponse(err);
  }
}
