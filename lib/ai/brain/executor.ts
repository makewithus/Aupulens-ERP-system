import AiCommandProposal from "@/models/ai/AiCommandProposal";
import { AI_ACTION_STATUS as A } from "@/lib/constants/statuses";
import { COMMAND_ACTIONS, CommandActionError } from "@/lib/ai/commandActions";
import { ErpToolError } from "@/lib/ai/erpQuery";
import { WRITE_TOOLS, requireToolAccess, type BrainScope } from "./catalogue";
import { STEP_REF } from "./planner";
import { recordAiAction } from "./audit";

type Step = {
  tool: string;
  args: Record<string, unknown>;
  summary: string;
  status: "pending" | "running" | "done" | "failed" | "skipped" | "interrupted";
  dependsOn?: number[];
  resultRef?: string;
  error?: string;
  isUncertain?: boolean;
  notLogged?: boolean;
  startedAt?: Date | string;
  completedAt?: Date | string;
};

export const STALE_LOCK_TIMEOUT_MS = 2 * 60 * 1000; // 2 minutes

export interface ExecutionState {
  runId: string;
  startedAt: Date | string;
  heartbeatAt: Date | string;
  currentStep: number;
  status: "running" | "completed" | "failed" | "skipped" | "interrupted";
  reconciledAt?: Date | string;
}

export type StepExecutionResult =
  | string
  | {
      id: string;
      properties?: Record<string, unknown>;
    };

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

function getDocProperty(raw: any, prop: string): unknown {
  if (prop === "id") return raw?._id ? String(raw._id) : raw?.id ? String(raw.id) : undefined;

  const docObj = raw && typeof raw === "object" && typeof raw.toObject === "function" ? raw.toObject() : raw;

  if (docObj && typeof docObj === "object" && docObj[prop] !== undefined) {
    return docObj[prop];
  }
  if (raw && typeof raw === "object" && raw[prop] !== undefined) {
    return raw[prop];
  }

  if (prop === "name") {
    return docObj?.header?.name ?? docObj?.header?.displayName ?? docObj?.name ?? raw?.header?.name ?? raw?.header?.displayName ?? raw?.name;
  }
  if (prop === "email") {
    return docObj?.contact_details?.email ?? docObj?.email ?? raw?.contact_details?.email ?? raw?.email;
  }
  if (prop === "phone") {
    return docObj?.contact_details?.phone ?? docObj?.phone ?? raw?.contact_details?.phone ?? raw?.phone;
  }
  if (prop === "is_company") {
    return docObj?.header?.is_company ?? docObj?.is_company ?? raw?.header?.is_company ?? raw?.is_company;
  }
  if (prop === "invoiceNumber") {
    return docObj?.number ?? docObj?.invoiceNumber ?? raw?.number ?? raw?.invoiceNumber;
  }
  if (prop === "orderNumber") {
    return docObj?.header?.name ?? docObj?.orderNumber ?? docObj?.number ?? raw?.header?.name ?? raw?.orderNumber ?? raw?.number;
  }
  if (prop === "quoteNumber") {
    return docObj?.quoteNumber ?? raw?.quoteNumber;
  }
  if (prop === "totalAmount") {
    return docObj?.totalAmount ?? docObj?.totals?.amountTotal ?? docObj?.totals?.total ?? raw?.totalAmount ?? raw?.totals?.amountTotal ?? raw?.totals?.total;
  }
  if (prop === "customerId") {
    const cid = docObj?.customerId ?? docObj?.header?.partnerId ?? raw?.customerId ?? raw?.header?.partnerId;
    return cid ? String(cid) : undefined;
  }
  if (prop === "partnerId") {
    const pid = docObj?.partnerId ?? raw?.partnerId;
    return pid ? String(pid) : undefined;
  }
  if (prop === "ownerId") {
    const oid = docObj?.owner ?? docObj?.ownerId ?? raw?.owner ?? raw?.ownerId;
    return oid ? String(oid) : undefined;
  }
  if (prop === "leadId") {
    const lid = docObj?.lead_id ?? docObj?.leadId ?? docObj?.linked_lead_id ?? raw?.lead_id ?? raw?.leadId ?? raw?.linked_lead_id;
    return lid ? String(lid) : undefined;
  }
  if (prop === "projectId") {
    const pid = docObj?.projectId ?? docObj?.project ?? raw?.projectId ?? raw?.project;
    return pid ? String(pid) : undefined;
  }
  if (prop === "assigneeId") {
    const aid = docObj?.assigneeId ?? docObj?.assignee ?? raw?.assigneeId ?? raw?.assignee;
    return aid ? String(aid) : undefined;
  }
  if (prop === "productId") {
    const prId = docObj?.productId ?? docObj?.header?.productId ?? raw?.productId ?? raw?.header?.productId;
    return prId ? String(prId) : undefined;
  }
  if (prop === "purchaseOrder") {
    const po = docObj?.purchaseOrder ?? docObj?.header?.sourceDocument ?? raw?.purchaseOrder ?? raw?.header?.sourceDocument;
    return po ? String(po) : undefined;
  }
  if (prop === "employeeId") {
    const eid = docObj?.employeeId ?? docObj?.employee ?? raw?.employeeId ?? raw?.employee;
    return eid ? String(eid) : undefined;
  }

  return undefined;
}

export function extractExportedProperties(
  tool: { exportedProperties?: readonly string[] } | undefined,
  outcome: { resultRef: string; result?: unknown }
): Record<string, unknown> {
  const properties: Record<string, unknown> = { id: outcome.resultRef };
  if (!tool?.exportedProperties?.length) return properties;

  for (const prop of tool.exportedProperties) {
    if (prop === "id") continue;
    const val = getDocProperty(outcome.result, prop);
    if (val !== undefined && val !== null) {
      if (typeof val === "object" && (val as any)._bsontype === "ObjectID") {
        properties[prop] = String(val);
      } else if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
        properties[prop] = val;
      } else if (val instanceof Date) {
        properties[prop] = val.toISOString();
      } else {
        properties[prop] = String(val);
      }
    }
  }
  return properties;
}

/**
 * Replace "{{step:N}}" or "{{step:N.property}}" with the record id or property produced by step N across top-level and nested objects/arrays.
 * Pure function: returns a deep copy without mutating the input arguments.
 */
export function resolveRefs(value: unknown, results: (string | StepExecutionResult)[]): any {
  if (typeof value === "string") {
    const m = value.match(STEP_REF);
    if (!m) return value;
    const stepIdx = Number(m[1]) - 1;
    const entry = results[stepIdx];
    if (!entry) throw new CommandActionError(`it depends on step ${m[1]}, which did not complete`);

    const propName = m[2];
    if (typeof entry === "string") {
      if (!propName || propName === "id") return entry;
      throw new CommandActionError(`cannot access property "${propName}" on step ${m[1]} result`);
    }

    if (!propName || propName === "id") {
      if (!entry.id) throw new CommandActionError(`it depends on step ${m[1]}, which produced no id`);
      return entry.id;
    }

    const val = entry.properties?.[propName];
    if (val === undefined || val === null) {
      throw new CommandActionError(`property "${propName}" was not produced by step ${m[1]}`);
    }
    return val;
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveRefs(item, results));
  }
  if (value !== null && typeof value === "object" && !(value instanceof Date) && !(value instanceof RegExp)) {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      out[key] = resolveRefs(val, results);
    }
    return out;
  }
  return value;
}

/**
 * Reconcile a stale or interrupted proposal against live database state.
 * Never blindly repeats an uncertain write. Preserves confirmed completed operations.
 */
export async function reconcileStaleProposal(
  proposal: any,
  scope: BrainScope
): Promise<{ message: string; ranAny: boolean; reconciled: boolean }> {
  if (!proposal || proposal.tenantId !== scope.tenantId) {
    throw new ErpToolError("PERMISSION_DENIED", "Access denied: proposal belongs to a different workspace.", 403);
  }

  const staleThreshold = new Date(Date.now() - STALE_LOCK_TIMEOUT_MS);
  const reconciliationRunId = `reconcile_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

  // Atomic claim: verify tenant, proposal status, executing flag, and stale heartbeat.
  // Rotates runId to reconciliationRunId, fencing out any slow lagging original process.
  const claimed: any = await AiCommandProposal.findOneAndUpdate(
    {
      _id: proposal._id,
      tenantId: scope.tenantId,
      status: A.PROPOSED,
      "params.executing": true,
      $or: [
        { "params.execution.heartbeatAt": { $lte: staleThreshold } },
        { "params.execution.heartbeatAt": { $exists: false }, updatedAt: { $lte: staleThreshold } },
      ],
    },
    {
      $set: {
        "params.execution.runId": reconciliationRunId,
        "params.execution.heartbeatAt": new Date(),
        "params.execution.status": "interrupted",
      },
    },
    { new: true }
  ).lean();

  if (!claimed) {
    throw new ErpToolError("BUSINESS_RULE", "This plan is already being run or reconciled.");
  }

  const steps: Step[] = claimed.params?.steps ? [...claimed.params.steps] : [];
  const results: StepExecutionResult[] = Array.isArray(claimed.params?.results) ? [...claimed.params.results] : [];
  let anyStepVerified = false;
  let hasInterruptedUncertain = false;
  let firstInterruptedIdx = -1;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const tool = WRITE_TOOLS[step.tool];

    if (step.status === "done") {
      let isVerified = false;
      try {
        isVerified = tool && step.resultRef ? await tool.verify(step.resultRef, step.args, scope.tenantId) : false;
      } catch {
        isVerified = false;
      }

      if (isVerified) {
        anyStepVerified = true;
      } else {
        step.status = "interrupted";
        step.isUncertain = true;
        step.error = "previously marked done, but record could not be verified in database";
        hasInterruptedUncertain = true;
        if (firstInterruptedIdx < 0) firstInterruptedIdx = i;
      }
    } else if (step.status === "running" || step.status === "pending") {
      if (firstInterruptedIdx < 0) firstInterruptedIdx = i;

      // Check if step had already recorded a resultRef before the crash
      if (step.resultRef) {
        let isVerified = false;
        try {
          isVerified = tool ? await tool.verify(step.resultRef, step.args, scope.tenantId) : false;
        } catch {
          isVerified = false;
        }
        if (isVerified) {
          step.status = "done";
          anyStepVerified = true;
          continue;
        }
      }

      // No verified result exists: leave in honest uncertain/interrupted state. Never blindly repeat an uncertain write.
      step.status = "interrupted";
      step.isUncertain = true;
      step.error = "interrupted before completion could be verified";
      hasInterruptedUncertain = true;

      // Mark all remaining downstream steps as skipped
      for (let j = i + 1; j < steps.length; j++) {
        steps[j].status = "skipped";
        steps[j].error = `prerequisite step ${i + 1} was interrupted`;
      }
      break;
    }
  }

  const doneCount = steps.filter((s) => s.status === "done").length;
  const allDone = steps.length > 0 && doneCount === steps.length;
  const outcome = allDone ? "completed" : anyStepVerified ? (hasInterruptedUncertain ? "interrupted" : "partial") : "failed";
  const executionStatus = allDone ? "completed" : hasInterruptedUncertain ? "interrupted" : "failed";
  const summaryPrefix = outcome === "completed" ? "" : outcome === "interrupted" ? "[INTERRUPTED] " : "[PARTIAL] ";
  const updatedSummary = summaryPrefix && !claimed.summary?.startsWith("[") ? `${summaryPrefix}${claimed.summary || ""}` : claimed.summary;

  try {
    await AiCommandProposal.updateOne(
      { _id: claimed._id, "params.execution.runId": reconciliationRunId },
      {
        $set: {
          status: A.EXECUTED,
          executedAt: new Date(),
          summary: updatedSummary,
          "params.executing": false,
          "params.steps": steps,
          "params.results": results,
          "params.outcome": outcome,
          "params.execution.status": executionStatus,
          "params.execution.heartbeatAt": new Date(),
          "params.execution.reconciledAt": new Date(),
        },
      }
    );
  } catch (err) {
    console.error("[ai-brain] could not persist reconciled proposal state", { proposalId: String(claimed._id), errorType: (err as Error)?.name });
  }

  const lines = steps.map((s, i) => {
    const sum = s.summary.replace(/\.$/, "");
    if (s.status === "done") {
      return `✓ ${i + 1}. ${sum} — reconciled: completed and verified in database.`;
    }
    if (s.status === "interrupted" || s.isUncertain) {
      return `? ${i + 1}. ${sum} — INTERRUPTED: outcome uncertain (${s.error || "requires manual verification"}).`;
    }
    if (s.status === "failed") {
      return `✗ ${i + 1}. ${sum} — NOT done: ${s.error || "failed"}.`;
    }
    if (s.status === "skipped") {
      return `– ${i + 1}. ${sum} — skipped (${s.error || "not run"}).`;
    }
    return `– ${i + 1}. ${sum} — not run.`;
  });

  let head = "";
  let advice = "";
  if (outcome === "completed") {
    head = `Execution was interrupted, but reconciliation verified all ${steps.length} step(s) completed successfully in your workspace:`;
  } else if (hasInterruptedUncertain) {
    head = `Execution was interrupted mid-workflow. Progress was safely reconciled without duplicating operations:`;
    advice = `\n\nManual verification required: Step ${firstInterruptedIdx + 1} was interrupted before completion could be established. Please inspect your records to check if changes were saved before retrying. Completed operations were preserved.`;
  } else {
    head = `Execution was interrupted and reconciled. No operations could be verified:`;
    advice = `\n\nNothing was changed or verified. You may safely re-plan this request.`;
  }

  return {
    message: `${head}\n${lines.join("\n")}${advice}`,
    ranAny: doneCount > 0,
    reconciled: true,
  };
}

export async function reconcileProposalById(proposalId: string, scope: BrainScope) {
  const proposal: any = await AiCommandProposal.findOne({ _id: proposalId, tenantId: scope.tenantId }).lean();
  if (!proposal) {
    throw new ErpToolError("BUSINESS_RULE", "Proposal not found in your workspace.");
  }
  return reconcileStaleProposal(proposal, scope);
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

  // Handle active or stale lock if already executing
  if (pending.params?.executing === true) {
    const lastHeartbeat = pending.params?.execution?.heartbeatAt
      ? new Date(pending.params.execution.heartbeatAt).getTime()
      : pending.updatedAt
        ? new Date(pending.updatedAt).getTime()
        : 0;
    const isStale = Date.now() - lastHeartbeat > STALE_LOCK_TIMEOUT_MS;

    if (!isStale) {
      throw new ErpToolError("BUSINESS_RULE", "This plan is already being run.");
    }

    // Lock is stale: reconcile the interrupted execution state safely
    return reconcileStaleProposal(pending, scope);
  }

  const runId = `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date();
  const locked: any = await AiCommandProposal.findOneAndUpdate(
    { _id: pending._id, status: A.PROPOSED, expiresAt: { $gt: new Date() }, "params.executing": { $ne: true } },
    {
      $set: {
        "params.executing": true,
        "params.execution": {
          runId,
          startedAt: now,
          heartbeatAt: now,
          currentStep: 0,
          status: "running",
        },
      },
    },
    { new: true },
  ).lean();
  if (!locked) throw new ErpToolError("BUSINESS_RULE", "This plan is already being run.");

  const steps: Step[] = locked.params.steps;
  const results: StepExecutionResult[] = Array.isArray(locked.params?.results) ? [...locked.params.results] : [];
  let failedAt = -1;

  let heartbeatUpdating = false;
  let ownershipLost = false;
  const heartbeatTimer = setInterval(async () => {
    if (heartbeatUpdating || ownershipLost) return;
    heartbeatUpdating = true;
    try {
      const hbRes = await AiCommandProposal.updateOne(
        { _id: locked._id, "params.execution.runId": runId },
        { $set: { "params.execution.heartbeatAt": new Date() } }
      );
      if (hbRes && hbRes.matchedCount === 0) {
        ownershipLost = true;
        clearInterval(heartbeatTimer);
      }
    } catch {
      // Safe heartbeat error handling: transient DB hiccups do not crash the execution loop
    } finally {
      heartbeatUpdating = false;
    }
  }, 20_000);
  heartbeatTimer.unref?.();

  try {
    for (const [i, step] of steps.entries()) {
      if (ownershipLost) {
        return {
          message: "This plan's execution was overtaken or reconciled by another process. Execution halted safely without changes.",
          ranAny: i > 0,
        };
      }

      if (failedAt >= 0) {
        step.status = "skipped";
        if (step.dependsOn?.length) {
          const unmet = step.dependsOn.find((dep) => {
            const depIdx = dep - 1;
            return !steps[depIdx] || steps[depIdx].status !== "done";
          });
          if (unmet !== undefined) {
            step.error = `prerequisite step ${unmet} did not complete`;
          }
        }
        continue;
      }

      // Check prerequisite steps if explicit dependsOn metadata exists
      if (step.dependsOn?.length) {
        const unmet = step.dependsOn.find((dep) => {
          const depIdx = dep - 1;
          return !steps[depIdx] || steps[depIdx].status !== "done";
        });
        if (unmet !== undefined) {
          step.status = "skipped";
          step.error = `prerequisite step ${unmet} did not complete`;
          continue;
        }
      }

      const tool = WRITE_TOOLS[step.tool];
      let writeStarted = false;
      step.status = "running";
      step.startedAt = new Date();

      // Heartbeat update and ownership check before step execution
      const startRes = await AiCommandProposal.updateOne(
        { _id: locked._id, "params.execution.runId": runId },
        {
          $set: {
            "params.execution.currentStep": i,
            "params.execution.heartbeatAt": new Date(),
          },
        }
      ).catch(() => ({ matchedCount: 0 }));

      if (startRes && startRes.matchedCount === 0) {
        ownershipLost = true;
        return {
          message: "This plan's execution was overtaken or reconciled by another process. Execution halted safely without changes.",
          ranAny: i > 0,
        };
      }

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
        step.completedAt = new Date();
        const exportedProps = extractExportedProperties(tool, outcome);
        results[i] = { id: outcome.resultRef, properties: exportedProps };

        // Immediately persist step progress and heartbeat to MongoDB with runId fence
        const progressRes = await AiCommandProposal.updateOne(
          { _id: locked._id, "params.execution.runId": runId },
          {
            $set: {
              "params.steps": steps,
              "params.results": results,
              "params.execution.currentStep": i + 1,
              "params.execution.heartbeatAt": new Date(),
            },
          }
        ).catch((err) => {
          console.error("[ai-brain] could not persist step progress", { proposalId: String(locked._id), step: i + 1, errorType: (err as Error)?.name });
          return { matchedCount: 0 };
        });

        if (progressRes && progressRes.matchedCount === 0) {
          ownershipLost = true;
          return {
            message: "This plan was reconciled by another process during execution. Intermediate writes were not overwritten.",
            ranAny: true,
          };
        }
      } catch (error) {
        const known = error instanceof CommandActionError || error instanceof ErpToolError;
        console.error("[ai-brain] step failed", { proposalId: String(locked._id), step: i + 1, tool: step.tool, errorType: (error as Error)?.name, message: (error as Error)?.message });
        step.status = "failed";
        step.error = known ? (error as Error).message : "an unexpected error occurred";
        // Business-rule refusals (known errors) are raised before saving unless marked uncertain; an unexpected error
        // once execute() has started (a DB or audit failure, a crash) may come after the save.
        if ((error as any)?.isUncertain === true || (writeStarted && !known)) {
          step.isUncertain = true;
        }
        failedAt = i;

        // Persist failure state with runId fence
        const failRes = await AiCommandProposal.updateOne(
          { _id: locked._id, "params.execution.runId": runId },
          {
            $set: {
              "params.steps": steps,
              "params.execution.heartbeatAt": new Date(),
            },
          }
        ).catch(() => ({ matchedCount: 0 }));

        if (failRes && failRes.matchedCount === 0) {
          ownershipLost = true;
          return {
            message: "This plan was reconciled by another process during execution. Failure state was not overwritten.",
            ranAny: i > 0,
          };
        }
      }
      // Only steps that changed something, or may have. A refusal changed nothing, and never affects the step's own result.
      if (step.status === "done" || step.isUncertain) {
        const logged = await recordAiAction({ scope, tool: step.tool, args: step.args, summary: step.summary, resultRef: step.resultRef, uncertain: step.isUncertain, planId: String(locked._id) });
        if (!logged) step.notLogged = true;
      }
    }

    const done = steps.filter((s) => s.status === "done").length;
    const outcome = done === steps.length ? "completed" : done ? "partial" : "failed";
    const executionStatus = outcome === "completed" ? "completed" : "failed";
    const summaryPrefix = outcome === "completed" ? "" : outcome === "partial" ? "[PARTIAL] " : "[FAILED] ";
    const updatedSummary = summaryPrefix && !locked.summary?.startsWith("[") ? `${summaryPrefix}${locked.summary || ""}` : locked.summary;

    try {
      const finalRes = await AiCommandProposal.updateOne(
        { _id: locked._id, "params.execution.runId": runId },
        {
          $set: {
            status: A.EXECUTED,
            executedAt: new Date(),
            summary: updatedSummary,
            "params.executing": false,
            "params.steps": steps,
            "params.results": results,
            "params.outcome": outcome,
            "params.execution.status": executionStatus,
            "params.execution.heartbeatAt": new Date(),
          },
        }
      );
      if (finalRes && finalRes.matchedCount === 0) {
        console.warn("[ai-brain] final outcome update skipped: runId ownership lost", { proposalId: String(locked._id), runId });
      }
    } catch (error) {
      console.error("[ai-brain] could not record plan outcome; the steps above already ran", { proposalId: String(locked._id), errorType: (error as Error)?.name });
    }

    const hasUncertainFailure = steps.some((s) => s.isUncertain);
    const lines = steps.map((s, i) => ({ ...s, summary: s.summary.replace(/\.$/, "") })).map((s, i) =>
      s.status === "done" ? `✓ ${i + 1}. ${s.summary} — done and verified.`
        : s.status === "failed" && s.isUncertain ? `? ${i + 1}. ${s.summary} — outcome uncertain, it may have been saved: ${String(s.error).replace(/\.+$/, "")}.`
        : s.status === "failed" ? `✗ ${i + 1}. ${s.summary} — NOT done: ${String(s.error).replace(/\.+$/, "")}.`
        : s.status === "skipped" && s.error ? `– ${i + 1}. ${s.summary} — skipped (${String(s.error).replace(/\.+$/, "")}).`
        : `– ${i + 1}. ${s.summary} — not run.`);
    const head = outcome === "completed" ? `Done. All ${steps.length} step${steps.length === 1 ? "" : "s"} completed and verified:`
      : outcome === "partial" ? `Partly done: ${done} of ${steps.length} steps completed. Step ${failedAt + 1} ${hasUncertainFailure ? "stopped with an uncertain outcome (it may have been saved — please check your records before retrying)" : "failed"}, so the remaining steps were not run. Completed steps were kept:`
      : hasUncertainFailure
        ? "Execution stopped with an uncertain outcome. Changes may have been saved in your workspace — please check your records before retrying:"
        : "Nothing was changed. The first step failed:";
    const auditNote = steps.some((s) => s.notLogged) ? "\n\nThis could not be recorded in the Activity Log, so it won't appear there. Please don't repeat it." : "";
    return { message: `${head}\n${lines.join("\n")}${auditNote}`, ranAny: done > 0 };
  } finally {
    clearInterval(heartbeatTimer);
  }
}
