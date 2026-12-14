import { NextRequest, NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import { decideGoalTask } from "@/lib/agents/goalPlanner";

const VALID_DECISIONS = new Set(["approve", "reject", "step", "resume"]);

export async function POST(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    const { id } = await context.params;
    const body = await req.json().catch(() => ({}));
    const decision = String(body?.decision ?? "");
    if (!VALID_DECISIONS.has(decision)) {
      return NextResponse.json(
        { error: 'decision must be "approve", "reject", "step", or "resume".', code: "BAD_REQUEST" },
        { status: 400 },
      );
    }

    const task = await decideGoalTask({
      tenantId: ctx.tenantId,
      taskId: id,
      actor: ctx.actor,
      decision: decision as "approve" | "reject" | "step" | "resume",
      reason: typeof body?.reason === "string" ? body.reason : undefined,
      runFirstStep: body?.runFirstStep !== false,
    });

    return NextResponse.json({ success: true, task });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to decide goal task";
    const status = /not found/i.test(msg) ? 404 : /cannot|invalid/i.test(msg) ? 409 : 500;
    return NextResponse.json({ error: msg }, { status });
  }
}

