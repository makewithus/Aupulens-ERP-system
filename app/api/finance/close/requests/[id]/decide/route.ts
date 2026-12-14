import { NextRequest, NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import { decideTwoPersonPeriodLock, PeriodLockError } from "@/lib/agents/closeManager";
import { WorkflowError } from "@/lib/workflows/types";

export async function POST(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    const { id } = await context.params;
    const body = await req.json().catch(() => ({}));
    const decision = body?.decision === "approve" || body?.decision === "reject" ? body.decision : null;
    if (!decision) {
      return NextResponse.json({ error: 'decision must be "approve" or "reject".', code: "BAD_REQUEST" }, { status: 400 });
    }

    const res = await decideTwoPersonPeriodLock({
      tenantId: ctx.tenantId,
      requestId: id,
      actor: ctx.actor,
      decision,
      note: typeof body?.note === "string" ? body.note : undefined,
      overrideReason: typeof body?.overrideReason === "string" ? body.overrideReason : undefined,
    });

    return NextResponse.json({ success: true, ...res });
  } catch (err) {
    if (err instanceof PeriodLockError) {
      return NextResponse.json(err.body, { status: err.status });
    }
    if (err instanceof WorkflowError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    console.error("[POST /api/finance/close/requests/[id]/decide]", err);
    return NextResponse.json({ error: "Failed to decide period close request" }, { status: 500 });
  }
}

