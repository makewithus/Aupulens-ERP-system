import { NextRequest, NextResponse } from "next/server";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import AgentSchedule from "@/models/ai/AgentSchedule";
import CloseRun from "@/models/ai/CloseRun";
import ComplianceCalendarEntry from "@/models/ai/ComplianceCalendarEntry";
import AiAnomaly from "@/models/ai/AiAnomaly";
import { seedDefaultAgentSchedules } from "@/lib/agents/proactive/schedules";
import { generateIndiaComplianceCalendar } from "@/lib/agents/proactive/complianceCalendar";
import { advanceCloseRunState, CloseOrchestratorError, decideCloseRunLock, orchestrateCloseRun } from "@/lib/agents/proactive/closeOrchestrator";
import { reviewDetectorFinding, runProactiveDetectors } from "@/lib/agents/proactive/detectors";
import {
  decidePlatformKillSwitch,
  flipKillSwitch,
  KillSwitchError,
  listKillSwitches,
  requestPlatformKillSwitch,
} from "@/lib/agents/proactive/killSwitches";
import { WorkflowError } from "@/lib/workflows/types";
import { runAstraCapabilityAndEvalReport } from "@/lib/agents/proactive/astraEval";

/**
 * PRA-01..10 (PRD §70.8 / §70.9): Unified API for proactive close runs, detector findings,
 * 5-scope kill switches, tenant agent schedules, India compliance calendar & Astra report.
 */

export const GET = withApiRoute(
  { roles: ["admin", "master-admin", "finance", "accountant", "auditor", "owner"] },
  async (req: NextRequest, ctx) => {
  // The Astra report runs the whole command eval suite: only on request (?includeEval=1), never on every load.
  const includeEval = (req.nextUrl ?? new URL(req.url)).searchParams.get("includeEval") === "1";
  const [schedules, closeRuns, compliance, findings, killSwitches] = await Promise.all([
    AgentSchedule.find({ tenantId: ctx.tenantId }).sort({ jobKey: 1 }).lean(),
    CloseRun.find({ tenantId: ctx.tenantId }).sort({ period: -1 }).limit(12).lean(),
    ComplianceCalendarEntry.find({ tenantId: ctx.tenantId }).sort({ dueDate: 1 }).limit(30).lean(),
    AiAnomaly.find({ tenantId: ctx.tenantId, silent: false }).sort({ createdAt: -1 }).limit(50).lean(),
    listKillSwitches(ctx.tenantId),
  ]);
  return NextResponse.json({
    success: true,
    schedules,
    closeRuns,
    compliance,
    findings,
    killSwitches,
    ...(includeEval ? { astraReport: runAstraCapabilityAndEvalReport() } : {}),
  });
});

export const POST = withApiRoute({ permission: "finance.ai.policy" }, async (req: NextRequest, ctx) => {
  try {
    const body = (await req.json().catch(() => ({}))) as Record<string, any>;
    const action = String(body.action ?? "");
    const actor = { kind: "user" as const, id: ctx.userId, name: ctx.userName, role: ctx.role };

    if (action === "seed_schedules") {
      const schedules = await seedDefaultAgentSchedules(ctx.tenantId);
      return NextResponse.json({ success: true, schedules });
    }
    if (action === "generate_calendar") {
      const now = new Date();
      const from = body.from ? new Date(String(body.from)) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      const to = body.to ? new Date(String(body.to)) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 3, 0));
      const compliance = await generateIndiaComplianceCalendar(ctx.tenantId, from, to);
      return NextResponse.json({ success: true, compliance });
    }
    if (action === "sweep_detectors") {
      const report = await runProactiveDetectors(ctx.tenantId);
      return NextResponse.json({ success: true, report });
    }
    if (action === "review_finding") {
      const outcome = body.outcome === "confirmed" ? "confirmed" : "dismissed";
      const result = await reviewDetectorFinding(ctx.tenantId, String(body.anomalyId ?? ""), outcome);
      return NextResponse.json({ success: true, result });
    }
    // Second approvers are never read from the body: a two-person change is a request another signed-in user decides.
    if (action === "flip_kill_switch") {
      const reason = String(body.reason ?? "Updated from proactive control");
      if (body.scope === "platform") {
        const approvalRequest = await requestPlatformKillSwitch({ active: Boolean(body.active), reason, actor });
        return NextResponse.json({ success: true, pending: true, approvalRequest });
      }
      const ks = await flipKillSwitch({
        tenantId: ctx.tenantId,
        scope: body.scope,
        targetKey: body.targetKey,
        active: Boolean(body.active),
        reason,
        actor,
      });
      return NextResponse.json({ success: true, killSwitch: ks });
    }
    if (action === "decide_platform_kill_switch") {
      const out = await decidePlatformKillSwitch({
        requestId: String(body.requestId ?? ""),
        decision: body.decision === "reject" ? "reject" : "approve",
        actor,
        note: typeof body.note === "string" ? body.note : undefined,
      });
      return NextResponse.json({ success: true, ...out });
    }
    if (action === "orchestrate_close") {
      const fiscalYear = Number(body.fiscalYear ?? new Date().getUTCFullYear());
      const month = Number(body.month ?? new Date().getUTCMonth() + 1);
      const out = await orchestrateCloseRun(ctx.tenantId, fiscalYear, month, { defaultOwnerId: ctx.userId });
      return NextResponse.json({ success: true, ...out });
    }
    if (action === "advance_close_run") {
      const fiscalYear = Number(body.fiscalYear ?? new Date().getUTCFullYear());
      const month = Number(body.month ?? new Date().getUTCMonth() + 1);
      const run = await advanceCloseRunState({
        tenantId: ctx.tenantId,
        fiscalYear,
        month,
        targetState: body.targetState,
        actor,
        ownerFallbackUserId: ctx.userId,
        reason: typeof body.reason === "string" ? body.reason : undefined,
      });
      return NextResponse.json({ success: true, closeRun: run });
    }
    if (action === "decide_close_lock") {
      const run = await decideCloseRunLock({
        tenantId: ctx.tenantId,
        requestId: String(body.requestId ?? ""),
        actor,
        decision: body.decision === "reject" ? "reject" : "approve",
        reason: typeof body.reason === "string" ? body.reason : undefined,
        note: typeof body.note === "string" ? body.note : undefined,
      });
      return NextResponse.json({ success: true, closeRun: run });
    }

    return NextResponse.json({ error: `Unknown proactive action "${action}".` }, { status: 400 });
  } catch (err) {
    if (err instanceof KillSwitchError || err instanceof CloseOrchestratorError || err instanceof WorkflowError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
    }
    return NextResponse.json({ error: err instanceof Error ? err.message : "Failed" }, { status: 500 });
  }
});
