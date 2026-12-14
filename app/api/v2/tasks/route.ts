import { NextRequest, NextResponse } from "next/server";
import { requireKernelSession } from "@/lib/kernel/http";
import AgentTask from "@/models/ai/AgentTask";
import connectDB from "@/lib/db";
import { planAndCreateGoalTask } from "@/lib/agents/goalPlanner";

export async function GET() {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    await connectDB();
    const tasks = await AgentTask.find({ tenantId: ctx.tenantId })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    return NextResponse.json({ success: true, tasks });
  } catch (err) {
    console.error("[GET /api/v2/tasks]", err);
    return NextResponse.json({ error: "Failed to list goal tasks" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requireKernelSession();
    if (ctx.error) return ctx.error;
    const body = await req.json().catch(() => ({}));
    const goal = String(body?.goal ?? "").trim();
    if (!goal) {
      return NextResponse.json({ error: "goal is required.", code: "BAD_REQUEST" }, { status: 400 });
    }

    const res = await planAndCreateGoalTask({
      tenantId: ctx.tenantId,
      goal,
      requestedBy: ctx.actor.id,
      maxSteps: typeof body?.maxSteps === "number" ? body.maxSteps : undefined,
      maxActions: typeof body?.maxActions === "number" ? body.maxActions : undefined,
    });

    return NextResponse.json(
      {
        success: true,
        task: res.task,
        attentionItemId: res.attentionItemId,
      },
      { status: 201 },
    );
  } catch (err) {
    console.error("[POST /api/v2/tasks]", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to plan goal task" },
      { status: 500 },
    );
  }
}

