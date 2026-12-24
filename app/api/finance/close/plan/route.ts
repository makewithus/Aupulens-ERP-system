import { NextResponse } from "next/server";
import { agentErrorResponse } from "@/lib/agents/http";
import { isFinanceOperatorRole, periodBounds } from "@/lib/agents/closeManager";
import { advanceCloseRunState, CloseOrchestratorError, decideCloseRunLock } from "@/lib/agents/proactive/closeOrchestrator";
import { canSeeModule } from "@/lib/agents/proposals";
import { businessDate } from "@/lib/accounting/reportDate";
import { closePeriodLabel, closePlan, latestClosePlan, parseCloseGoal, runClosePlan } from "@/lib/finance/closePlan";
import { withoutCodes } from "@/lib/finance/homeDecisions";
import { withApiRoute, type ApiRouteContext } from "@/lib/platform/access/routeGuard";

const refuse = (status: number, code: string, error: string) => NextResponse.json({ error, code }, { status });
const forbidden = (ctx: ApiRouteContext) => (canSeeModule(ctx.role, "finance") || isFinanceOperatorRole(ctx.role) ? null : refuse(403, "FORBIDDEN", "Forbidden for your role"));

function failure(err: unknown) {
  if (err instanceof CloseOrchestratorError) return refuse(err.status, err.code, withoutCodes(err.message, true));
  return agentErrorResponse(err);
}

/** SCR-04: the close someone last asked for, with the state of each step, or null. */
export const GET = withApiRoute({}, async (_req, ctx) => {
  const no = forbidden(ctx);
  if (no) return no;
  try {
    return NextResponse.json({ success: true, plan: await latestClosePlan(ctx.tenantId, ctx.userId) });
  } catch (err) {
    return failure(err);
  }
});

/** `preview` a goal, `run` it, or take one of the decisions that stay with people. */
export const POST = withApiRoute({}, async (req, ctx) => {
  const no = forbidden(ctx);
  if (no) return no;
  try {
    const body = await req.json().catch(() => ({}));
    const goal = typeof body.goal === "string" ? body.goal.trim() : "";
    if (!goal) return refuse(400, "BAD_REQUEST", "Say which month to close.");
    const { year, month } = parseCloseGoal(goal);
    const actor = { kind: "user" as const, id: ctx.userId, name: ctx.userName, role: ctx.role };
    let problems: string[] = [];

    if (body.action === "preview") {
      // Nothing to do: the plan below is the answer.
    } else if (!isFinanceOperatorRole(ctx.role)) {
      return refuse(403, "FORBIDDEN", "Only finance and admin users can run a close.");
    } else if (body.action === "run") {
      problems = await runClosePlan(ctx.tenantId, year, month, goal, actor);
    } else if (body.action === "soft_close" || body.action === "request_lock") {
      if (businessDate(new Date())! <= periodBounds(year, month).periodEnd.toISOString().slice(0, 10)) {
        return refuse(422, "PERIOD_NOT_ENDED", `${closePeriodLabel(year, month)} has not ended yet.`);
      }
      if (body.action === "request_lock") {
        const soft = (await closePlan(ctx.tenantId, year, month, ctx.userId)).steps.find((s) => s.id === "soft_close");
        if (soft?.state !== "Done") return refuse(409, "NOT_SOFT_CLOSED", "Soft-close the month before you ask for the lock.");
      }
      await advanceCloseRunState({ tenantId: ctx.tenantId, fiscalYear: year, month, targetState: body.action === "soft_close" ? "soft_closed" : "locked", actor, ownerFallbackUserId: ctx.userId });
    } else if (body.action === "decide_lock") {
      if (body.decision !== "approve" && body.decision !== "reject") return refuse(400, "BAD_REQUEST", "Approve or reject the lock.");
      await decideCloseRunLock({ tenantId: ctx.tenantId, requestId: String(body.requestId ?? ""), actor, decision: body.decision });
    } else {
      return refuse(400, "BAD_REQUEST", "Unknown action.");
    }
    return NextResponse.json({ success: true, problems, plan: await closePlan(ctx.tenantId, year, month, ctx.userId) });
  } catch (err) {
    return failure(err);
  }
});
