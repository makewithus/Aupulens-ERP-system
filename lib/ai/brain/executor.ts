import AiCommandProposal from "@/models/ai/AiCommandProposal";
import { AI_ACTION_STATUS as A } from "@/lib/constants/statuses";
import { COMMAND_ACTIONS, CommandActionError } from "@/lib/ai/commandActions";
import { ErpToolError } from "@/lib/ai/erpQuery";
import { WRITE_TOOLS, requireToolAccess, type BrainScope } from "./catalogue";
import { STEP_REF } from "./planner";
import { recordAiAction } from "./audit";

type Step = { tool: string; args: Record<string, unknown>; summary: string; status: "pending" | "done" | "failed" | "skipped"; resultRef?: string; error?: string; isUncertain?: boolean; notLogged?: boolean };

const openPlanFilter = (scope: BrainScope, conversationId: string) => ({
  tenantId: scope.tenantId, userId: scope.userId, actionType: "ai_plan", "params.conversationId": conversationId, status: A.PROPOSED,
});

/** The open (unconfirmed) plan in this conversation, if any. Plans are bound to tenant, user and conversation. */
export async function findPendingPlan(scope: BrainScope, conversationId: string) {
  return AiCommandProposal.findOne(openPlanFilter(scope, conversationId)).sort({ createdAt: -1 }).select("_id expiresAt").lean();
}

export async function cancelPlan(scope: BrainScope, conversationId: string) {
  const r = await AiCommandProposal.updateMany({ ...openPlanFilter(scope, conversationId), "params.executing": { $ne: true } }, { $set: { status: A.REJECTED } });
  return r.modifiedCount ? "Plan cancelled. Nothing was changed." : "There's no plan waiting for confirmation in this conversation.";
}

/** Replace "{{step:N}}" with the record id produced by step N. Only top-level id fields can carry references. */
function resolveRefs(args: Record<string, unknown>, results: string[]) {
  const out = { ...args };
  for (const [key, value] of Object.entries(out)) {
    const m = typeof value === "string" ? value.match(STEP_REF) : null;
    if (!m) continue;
    const ref = results[Number(m[1]) - 1];
    if (!ref) throw new CommandActionError(`it depends on step ${m[1]}, which did not complete`);
    out[key] = ref;
  }
  return out;
}

/**
 * Run a confirmed plan once: lock it, then for each step re-check permission (from the session role), run the
 * existing action, verify the persisted result, and record the step. The first failure stops the plan; completed
 * steps are kept (no automatic undo in Phase 1) and the report says exactly what did and did not happen.
 */
export async function confirmPlan(scope: BrainScope, conversationId: string): Promise<{ message: string; ranAny: boolean }> {
  const pending: any = await AiCommandProposal.findOne(openPlanFilter(scope, conversationId)).sort({ createdAt: -1 }).lean();
  // Normal replies, not errors: the chat shows them as ordinary messages.
  if (!pending) return { message: "There's no plan waiting for confirmation in this conversation. Nothing was changed.", ranAny: false };
  if (pending.params?.executing !== true && new Date(pending.expiresAt).getTime() <= Date.now()) {
    await AiCommandProposal.updateOne({ _id: pending._id, status: A.PROPOSED, "params.executing": { $ne: true } }, { $set: { status: A.EXPIRED } });
    return { message: "This plan has expired and was not run. Please ask again.", ranAny: false };
  }
  const locked: any = await AiCommandProposal.findOneAndUpdate(
    { _id: pending._id, status: A.PROPOSED, expiresAt: { $gt: new Date() }, "params.executing": { $ne: true } },
    { $set: { "params.executing": true } },
    { new: true },
  ).lean();
  if (!locked) throw new ErpToolError("BUSINESS_RULE", "This plan is already being run.");

  const steps: Step[] = locked.params.steps;
  const results: string[] = [];
  let failedAt = -1;
  for (const [i, step] of steps.entries()) {
    if (failedAt >= 0) { step.status = "skipped"; continue; }
    const tool = WRITE_TOOLS[step.tool];
    let writeStarted = false;
    try {
      if (!tool) throw new CommandActionError("this action is no longer available to the assistant");
      const def = COMMAND_ACTIONS[tool.action];
      await requireToolAccess(step.tool, scope); // re-checked at execution time
      const args = resolveRefs(step.args, results);
      // Re-checked now: e.g. a matching customer may have been created since the plan was shown.
      const check = await tool.precheck?.(args, scope);
      if (check?.ask) throw new CommandActionError(check.ask);
      writeStarted = true;
      // Trusted run-once key: the locked proposal and step, never anything the model supplied.
      const outcome = await def.execute(args, scope.tenantId, scope.userId, { idempotencyKey: `${String(locked._id)}:${i}` });
      const verified = await tool.verify(outcome.resultRef, args, scope.tenantId);
      if (!verified) {
        const verifyErr = new CommandActionError("it ran, but the result could not be verified in the database — please check your records before retrying");
        (verifyErr as any).isUncertain = true;
        throw verifyErr;
      }
      step.status = "done";
      step.resultRef = outcome.resultRef;
      results[i] = outcome.resultRef;
    } catch (error) {
      const known = error instanceof CommandActionError || error instanceof ErpToolError;
      if (!known) console.error("[ai-brain] step failed", { proposalId: String(locked._id), step: i + 1, tool: step.tool, errorType: (error as Error)?.name });
      step.status = "failed";
      step.error = known ? (error as Error).message : "an unexpected error occurred";
      // Business-rule refusals (known errors) are raised before saving unless marked uncertain; an unexpected error
      // once execute() has started (a DB or audit failure, a crash) may come after the save.
      if ((error as any)?.isUncertain === true || (writeStarted && !known)) {
        step.isUncertain = true;
      }
      failedAt = i;
    }
    // Only steps that changed something, or may have. A refusal changed nothing, and never affects the step's own result.
    if (step.status === "done" || step.isUncertain) {
      const logged = await recordAiAction({ scope, tool: step.tool, args: step.args, summary: step.summary, resultRef: step.resultRef, uncertain: step.isUncertain, planId: String(locked._id) });
      if (!logged) step.notLogged = true;
    }
  }

  const done = steps.filter((s) => s.status === "done").length;
  const outcome = done === steps.length ? "completed" : done ? "partial" : "failed";
  try {
    // The lock stays set, so the plan can never run a second time, whatever happens to this write.
    await AiCommandProposal.updateOne({ _id: locked._id }, { $set: { status: A.EXECUTED, executedAt: new Date(), "params.steps": steps, "params.outcome": outcome } });
  } catch (error) {
    console.error("[ai-brain] could not record plan outcome; the steps above already ran", { proposalId: String(locked._id), errorType: (error as Error)?.name });
  }

  const hasUncertainFailure = steps.some((s) => s.isUncertain);
  const lines = steps.map((s, i) => ({ ...s, summary: s.summary.replace(/\.$/, "") })).map((s, i) =>
    s.status === "done" ? `✓ ${i + 1}. ${s.summary} — done and verified.`
      : s.status === "failed" && s.isUncertain ? `? ${i + 1}. ${s.summary} — outcome uncertain, it may have been saved: ${String(s.error).replace(/\.+$/, "")}.`
      : s.status === "failed" ? `✗ ${i + 1}. ${s.summary} — NOT done: ${String(s.error).replace(/\.+$/, "")}.`
      : `– ${i + 1}. ${s.summary} — not run.`);
  const head = outcome === "completed" ? `Done. All ${steps.length} step${steps.length === 1 ? "" : "s"} completed and verified:`
    : outcome === "partial" ? `Partly done: ${done} of ${steps.length} steps completed. Step ${failedAt + 1} ${hasUncertainFailure ? "stopped with an uncertain outcome (it may have been saved — please check your records before retrying)" : "failed"}, so the remaining steps were not run. Completed steps were kept:`
    : hasUncertainFailure
      ? "Execution stopped with an uncertain outcome. Changes may have been saved in your workspace — please check your records before retrying:"
      : "Nothing was changed. The first step failed:";
  const auditNote = steps.some((s) => s.notLogged) ? "\n\nThis could not be recorded in the Activity Log, so it won't appear there. Please don't repeat it." : "";
  return { message: `${head}\n${lines.join("\n")}${auditNote}`, ranAny: done > 0 };
}
