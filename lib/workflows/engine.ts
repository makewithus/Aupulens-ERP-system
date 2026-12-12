import crypto from "node:crypto";
import mongoose, { type ClientSession } from "mongoose";
import AiEvent from "@/models/ai/AiEvent";
import AiActionProposal from "@/models/ai/AiActionProposal";
import Workflow, { WORKFLOW_STATUS, type IWorkflow, type IWorkflowStep } from "@/models/studio/Workflow";
import WorkflowRun, {
  WORKFLOW_RUN_STATUS,
  type IWorkflowRun,
  type IWorkflowStepResult,
  type WorkflowRunStatus,
} from "@/models/studio/WorkflowRun";
import CrmNotification from "@/models/crm/Notification";
import CrmTask from "@/models/crm/Task";
import CrmActivity from "@/models/crm/Activity";
import CrmCommunication from "@/models/crm/Communication";
import CrmContract from "@/models/crm/Contract";
import { AI_ACTION_STATUS, AI_ACTION_TYPE } from "@/lib/constants/statuses";
import { availableActions, getDocType, patchDocument, transition, type KernelActor } from "@/lib/kernel";
import { resolveTenantAiSettings, callClaudeForTenant } from "@/lib/ai/tenantAi";
import { createApprovalRequestForPolicy, decideApprovalRequest } from "./approvals";
import {
  evaluateJsonLogic,
  evaluateUnifiedConditions,
  interpolateArgs,
  normalizeWorkflowStep,
  resolveTriggerEventKey,
  WorkflowError,
} from "./types";

/**
 * PLT-08 (CM03 pp. 9-10, 34): Unified workflow execution core, durable approval & wait
 * resumption, kernel.transition() bridge (system actor), and dry-run replay over business_events.
 */

export const WORKFLOW_SYSTEM_ACTOR: KernelActor = {
  kind: "system",
  id: "workflow-engine",
  name: "Aupulens Workflow Engine",
};

const CRM_ENTITY_MODELS: Record<string, string> = {
  Lead: "CrmLead",
  Opportunity: "CrmOpportunity",
  Quote: "CrmQuote",
  Case: "CrmCase",
  Contract: "CrmContract",
  Account: "CrmAccount",
};

export interface WorkflowExecutionOutput {
  runId: mongoose.Types.ObjectId;
  status: WorkflowRunStatus;
  conditionsMet: boolean;
  stepResults: IWorkflowStepResult[];
  approvalRequestId?: mongoose.Types.ObjectId;
  error?: string;
}

export interface DryRunEventSimulation {
  eventId?: string;
  eventKey: string;
  occurredAt?: string;
  conditionsMet: boolean;
  wouldStatus: WorkflowRunStatus;
  stepResults: IWorkflowStepResult[];
}

export interface DryRunReplayReport {
  workflowId: string;
  workflowName: string;
  eventKey: string | null;
  replayedCount: number;
  matchedCount: number;
  simulations: DryRunEventSimulation[];
}

function buildWorkflowVars(payload: Record<string, unknown>, extra?: Record<string, unknown>): Record<string, unknown> {
  const doc = (payload.doc as Record<string, unknown>) ?? payload;
  return {
    payload,
    doc,
    ...(payload.party ? { party: payload.party } : {}),
    ...(payload.item ? { item: payload.item } : {}),
    ...(payload.event ? { event: payload.event } : {}),
    ...(extra ?? {}),
  };
}

function resolveDocRef(args: Record<string, unknown>, vars: Record<string, unknown>) {
  const payload = (vars.payload as Record<string, unknown>) ?? {};
  const doc = (vars.doc as Record<string, unknown>) ?? {};
  const docType = String(args.docType ?? payload.docType ?? doc.docType ?? "").trim();
  const docId = String(args.docId ?? args.documentId ?? payload.documentId ?? doc._id ?? "").trim();
  return { docType, docId };
}

function isKernelRegistered(docType: string): boolean {
  if (!docType) return false;
  try {
    getDocType(docType);
    return true;
  } catch {
    return false;
  }
}

async function runSingleActionStep(
  stepAction: string,
  rawArgs: Record<string, unknown>,
  ctx: {
    tenantId: string;
    runId: mongoose.Types.ObjectId;
    stepIndex: number;
    actorId: string;
    workflowName: string;
    vars: Record<string, unknown>;
    session?: ClientSession | null;
    afterCommit?: Array<() => Promise<void> | void>;
  },
): Promise<{ message: string; output?: unknown }> {
  const args = interpolateArgs(rawArgs, ctx.vars);
  const payload = (ctx.vars.payload as Record<string, unknown>) ?? {};
  const { session, afterCommit } = ctx;

  switch (stepAction) {
    case "log":
      return { message: `Logged: ${String(args.message ?? "")}` };

    case "set_context": {
      const key = String(args.key ?? "").trim();
      if (!key) throw new Error("set_context requires a variable name");
      ctx.vars[key] = args.value;
      return { message: `Set ${key}`, output: { [key]: args.value } };
    }

    case "transition": {
      const { docType, docId } = resolveDocRef(args, ctx.vars);
      const kernelAction = String(args.action ?? args.transition ?? "").trim();
      if (!docType || !docId || !kernelAction) {
        throw new Error("transition step requires docType, docId, and action");
      }
      const res = await transition({
        tenantId: ctx.tenantId,
        docType,
        docId,
        action: kernelAction,
        actor: WORKFLOW_SYSTEM_ACTOR,
        idempotencyKey: `wf:${String(ctx.runId)}:step:${ctx.stepIndex}`,
        payload: (args.payload as Record<string, unknown>) ?? undefined,
        reason: args.reason ? String(args.reason) : `Triggered by workflow "${ctx.workflowName}"`,
        session,
        afterCommit,
      });
      return {
        message: `Transitioned ${docType}:${docId} via "${kernelAction}" -> ${res.doc?.status ?? res.doc?.state ?? "done"}`,
        output: { docType, docId, action: kernelAction, deduped: res.deduped },
      };
    }

    case "set_field": {
      const { docType, docId } = resolveDocRef(args, ctx.vars);
      const fields =
        args.fields && typeof args.fields === "object" && !Array.isArray(args.fields)
          ? (args.fields as Record<string, unknown>)
          : Object.fromEntries(
              Object.entries(args).filter(
                ([k]) => !["docType", "docId", "documentId", "entity", "entityId"].includes(k),
              ),
            );

      if (docType && isKernelRegistered(docType)) {
        const res = await patchDocument({
          tenantId: ctx.tenantId,
          docType,
          docId,
          patch: fields,
          actor: WORKFLOW_SYSTEM_ACTOR,
          session,
        });
        return { message: `Patched kernel document ${docType}:${docId}`, output: res.doc?._id };
      }

      const entity = String(args.entity ?? payload.entity ?? "");
      const entityId = String(args.entityId ?? payload.documentId ?? payload._id ?? docId ?? "");
      const modelName = CRM_ENTITY_MODELS[entity] || (entity ? `Crm${entity}` : "");
      const Model = modelName ? mongoose.models[modelName] : undefined;
      if (!Model || !entityId) {
        throw new Error(`set_field could not resolve target model "${entity || docType}" or id`);
      }
      await Model.updateOne(
        { _id: entityId, tenantId: ctx.tenantId },
        { $set: fields },
        { session: session ?? undefined },
      );
      return { message: `Updated ${entity}:${entityId}`, output: fields };
    }

    case "change_status": {
      const { docType, docId } = resolveDocRef(args, ctx.vars);
      if (docType && isKernelRegistered(docType)) {
        const actionName = String(args.action ?? args.status ?? "");
        const res = await transition({
          tenantId: ctx.tenantId,
          docType,
          docId,
          action: actionName,
          actor: WORKFLOW_SYSTEM_ACTOR,
          idempotencyKey: `wf:${String(ctx.runId)}:step:${ctx.stepIndex}`,
          reason: args.reason ? String(args.reason) : undefined,
          session,
          afterCommit,
        });
        return { message: `Transitioned ${docType}:${docId} via "${actionName}"`, output: res.doc?._id };
      }
      const entity = String(args.entity ?? payload.entity ?? "");
      const entityId = String(args.entityId ?? payload.documentId ?? payload._id ?? docId ?? "");
      const modelName = CRM_ENTITY_MODELS[entity] || (entity ? `Crm${entity}` : "");
      const Model = modelName ? mongoose.models[modelName] : undefined;
      if (!Model || !entityId) throw new Error(`change_status target "${entity}" unavailable`);
      const nextSet = args.fields && typeof args.fields === "object" ? args.fields : args;
      await Model.updateOne(
        { _id: entityId, tenantId: ctx.tenantId },
        { $set: nextSet },
        { session: session ?? undefined },
      );
      return { message: `Updated status on ${entity}:${entityId}` };
    }

    case "notify": {
      const targetUser = String(args.userId ?? ctx.actorId);
      if (!mongoose.Types.ObjectId.isValid(targetUser)) {
        throw new Error("No valid owner userId to notify");
      }
      await CrmNotification.create(
        [
          {
            tenantId: ctx.tenantId,
            userId: new mongoose.Types.ObjectId(targetUser),
            type: "AutomationAlert",
            title: String(args.title || "Workflow notification"),
            message: String(args.message || `Triggered by ${ctx.workflowName}`),
            deliveryMethod: "InApp",
          },
        ],
        { session: session ?? undefined },
      );
      return { message: "Notification created" };
    }

    case "create_task": {
      const assignee = String(args.assignedToId ?? payload.owner_id ?? payload.assigned_to_id ?? ctx.actorId);
      if (!mongoose.Types.ObjectId.isValid(assignee)) {
        throw new Error("create_task requires a valid assignee ObjectId");
      }
      const created = await CrmTask.create(
        [
          {
            tenantId: ctx.tenantId,
            title: String(args.title || `Task from ${ctx.workflowName}`),
            related_record_type: String(args.entity ?? payload.entity ?? "General"),
            related_record_id: args.entityId ?? payload.documentId ?? payload._id,
            due_date: args.dueDate ? new Date(String(args.dueDate)) : new Date(Date.now() + 86_400_000),
            assigned_to_id: new mongoose.Types.ObjectId(assignee),
            owner_id: new mongoose.Types.ObjectId(assignee),
            priority: String(args.priority || "High"),
            createdBy: new mongoose.Types.ObjectId(
              mongoose.Types.ObjectId.isValid(ctx.actorId) ? ctx.actorId : assignee,
            ),
          },
        ],
        { session: session ?? undefined },
      );
      return { message: `Task created: ${created[0].title}`, output: { taskId: String(created[0]._id) } };
    }

    case "create_activity": {
      const ownerId = String(payload.owner_id ?? ctx.actorId);
      const created = await CrmActivity.create(
        [
          {
            tenantId: ctx.tenantId,
            activity_type: "System",
            record_type: String(args.entity ?? payload.entity ?? "General"),
            record_id: args.entityId ?? payload.documentId ?? payload._id,
            subject: String(args.subject || `Activity generated by ${ctx.workflowName}`),
            status: "Completed",
            owner_id: mongoose.Types.ObjectId.isValid(ownerId) ? new mongoose.Types.ObjectId(ownerId) : undefined,
            createdBy: mongoose.Types.ObjectId.isValid(ctx.actorId)
              ? new mongoose.Types.ObjectId(ctx.actorId)
              : undefined,
          },
        ],
        { session: session ?? undefined },
      );
      return { message: "Activity logged", output: { activityId: String(created[0]._id) } };
    }

    case "send_message": {
      const channel = String(args.channel ?? "Email");
      const recipient = String(args.recipient ?? payload.email ?? payload.phone ?? "unknown");
      await CrmCommunication.create(
        [
          {
            tenantId: ctx.tenantId,
            recordType: String(args.entity ?? payload.entity ?? "General"),
            recordId: args.entityId ?? payload.documentId ?? payload._id,
            channel,
            direction: "outbound",
            message: String(args.message ?? `Automated ${channel} from ${ctx.workflowName}`),
            sender: "system@aupulens.com",
            recipient,
            status: "Sent",
            sentAt: new Date(),
            createdBy: mongoose.Types.ObjectId.isValid(ctx.actorId)
              ? new mongoose.Types.ObjectId(ctx.actorId)
              : undefined,
          },
        ],
        { session: session ?? undefined },
      );
      return { message: `${channel} queued to ${recipient}` };
    }

    case "create_related_record": {
      const target = String(args.target ?? "");
      const entity = String(args.entity ?? payload.entity ?? "");
      const entityId = String(args.entityId ?? payload.documentId ?? payload._id ?? "");
      if (target === "Contract" && entity === "Quote" && entityId) {
        const contract = await CrmContract.create(
          [
            {
              tenantId: ctx.tenantId,
              contract_number: `CTR-${Date.now().toString(36).toUpperCase()}`,
              account_id: payload.account_id,
              quote_id: entityId,
              owner_id: payload.owner_id || ctx.actorId,
              status: "Active",
              start_date: new Date(),
              end_date: new Date(Date.now() + 31_536_000_000),
              contract_value: Number(payload.grand_total ?? 0),
              billing_frequency: "Annual",
              createdBy: mongoose.Types.ObjectId.isValid(ctx.actorId)
                ? new mongoose.Types.ObjectId(ctx.actorId)
                : undefined,
            },
          ],
          { session: session ?? undefined },
        );
        return { message: `Contract created`, output: { contractId: String(contract[0]._id) } };
      }
      return { message: `Skipped unsupported related record target "${target}"` };
    }

    case "webhook": {
      const url = String(args.url ?? "");
      if (!/^https?:\/\//.test(url)) throw new Error("Webhook URL must be http(s)");
      const body = JSON.stringify({ vars: ctx.vars, firedAt: new Date().toISOString() });
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      const secret = String(args.secret ?? "");
      if (secret) {
        headers["X-Aupulens-Signature"] = crypto.createHmac("sha256", secret).update(body).digest("hex");
      }
      const res = await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`Webhook returned HTTP ${res.status}`);
      return { message: `Webhook delivered (HTTP ${res.status})`, output: { status: res.status } };
    }

    case "ai_summarize": {
      const instruction = String(args.instruction ?? "");
      const outputKey = String(args.outputKey ?? "aiResult").trim() || "aiResult";
      const { tier, aiSettings } = await resolveTenantAiSettings(ctx.tenantId);
      const result = await callClaudeForTenant(
        ctx.tenantId,
        tier,
        aiSettings,
        `${instruction}\n\nContext (JSON):\n${JSON.stringify(ctx.vars).slice(0, 8000)}`,
        { systemPrompt: "You are an ERP automation assistant. Be concise and factual.", maxTokens: 600 },
      );
      if (!("text" in result)) throw new Error(result.error);
      ctx.vars[outputKey] = result.text;
      return { message: `AI result stored in ${outputKey}`, output: { outputKey } };
    }

    default:
      throw new Error(`No runner for workflow action "${stepAction}"`);
  }
}

async function simulateStep(
  rawStep: IWorkflowStep,
  stepIndex: number,
  tenantId: string,
  vars: Record<string, unknown>,
): Promise<IWorkflowStepResult> {
  const step = normalizeWorkflowStep(rawStep);
  const started = Date.now();

  if (step.kind === "action") {
    const args = interpolateArgs(step.args, vars);
    let detail = `Would run action "${step.action}"`;
    if (step.action === "transition") {
      const { docType, docId } = resolveDocRef(args, vars);
      const actionName = String(args.action ?? args.transition ?? "");
      if (docType && docId && mongoose.Types.ObjectId.isValid(docId) && isKernelRegistered(docType)) {
        try {
          const check = await availableActions(tenantId, docType, docId, WORKFLOW_SYSTEM_ACTOR);
          const match = check.actions.find((a) => a.action === actionName);
          detail = match
            ? match.allowed
              ? `Would transition ${docType}:${docId} (${check.state} -> ${match.to})`
              : `Blocked transition ${docType}:${docId}: ${match.blockedReason}`
            : `Action "${actionName}" unavailable in state "${check.state}"`;
        } catch (err) {
          detail = `Transition simulation (${docType}): ${err instanceof Error ? err.message : String(err)}`;
        }
      }
    } else if (step.action === "set_context") {
      const key = String(args.key ?? "").trim();
      if (key) vars[key] = args.value;
      detail = `Would set context.${key}`;
    } else if (step.action === "log") {
      detail = `Would log: ${String(args.message ?? "")}`;
    }
    return {
      index: stepIndex,
      type: step.action,
      kind: "action",
      status: "simulated",
      input: args,
      message: detail,
      durationMs: Date.now() - started,
    };
  }

  if (step.kind === "approval") {
    return {
      index: stepIndex,
      type: `approval:${step.policyKey}`,
      kind: "approval",
      status: "simulated",
      input: { policyKey: step.policyKey },
      message: `Would pause for approval policy "${step.policyKey}"`,
      durationMs: Date.now() - started,
    };
  }

  if (step.kind === "agent") {
    return {
      index: stepIndex,
      type: `agent:${step.agentId}`,
      kind: "agent",
      status: "simulated",
      input: { agentId: step.agentId },
      message: `Would request proposal from agent "${step.agentId}"`,
      durationMs: Date.now() - started,
    };
  }

  return {
    index: stepIndex,
    type: `wait:${step.until.event}`,
    kind: "wait",
    status: "simulated",
    input: { until: step.until },
    message: `Would wait for event "${step.until.event}"`,
    durationMs: Date.now() - started,
  };
}

export async function executeUnifiedWorkflow(
  workflow: IWorkflow,
  opts: {
    payload: Record<string, unknown>;
    trigger: string;
    triggerEventId?: string;
    userId?: string;
    vars?: Record<string, unknown>;
    startStepIndex?: number;
    existingRun?: IWorkflowRun;
    executionMode?: "live" | "dry_run";
    session?: ClientSession | null;
    afterCommit?: Array<() => Promise<void> | void>;
  },
): Promise<WorkflowExecutionOutput> {
  const mode = opts.executionMode ?? "live";
  const startStepIndex = opts.startStepIndex ?? 0;
  const vars = opts.vars ? { ...opts.vars } : buildWorkflowVars(opts.payload, { trigger: opts.trigger });
  const steps = workflow.steps ?? [];
  const stepResults: IWorkflowStepResult[] = opts.existingRun ? [...(opts.existingRun.stepResults ?? [])] : [];
  const runId = (opts.existingRun?._id as mongoose.Types.ObjectId) ?? new mongoose.Types.ObjectId();
  const actorId = opts.userId ?? String(workflow.createdBy);

  if (startStepIndex === 0) {
    const conditionsMet = evaluateUnifiedConditions(workflow.conditions, workflow.conditionsJsonLogic, vars);
    if (!conditionsMet) {
      if (mode === "dry_run") {
        return { runId, status: WORKFLOW_RUN_STATUS.DRY_RUN, conditionsMet: false, stepResults: [] };
      }
      const created = await WorkflowRun.create(
        [
          {
            _id: runId,
            tenantId: workflow.tenantId,
            workflowId: workflow._id,
            ...(workflow.key ? { workflowKey: workflow.key } : {}),
            workflowVersion: workflow.version,
            trigger: opts.trigger,
            ...(opts.triggerEventId ? { triggerEventId: opts.triggerEventId } : {}),
            executionMode: "live",
            status: WORKFLOW_RUN_STATUS.SKIPPED,
            conditionsMet: false,
            currentStepIndex: 0,
            stepResults: [],
            completedAt: new Date(),
          },
        ],
        { session: opts.session ?? undefined },
      );
      return { runId: created[0]._id as mongoose.Types.ObjectId, status: WORKFLOW_RUN_STATUS.SKIPPED, conditionsMet: false, stepResults: [] };
    }
  }

  let pausedStatus: WorkflowRunStatus | null = null;
  let pausedAtIndex = startStepIndex;
  let waitUntil: { event?: string; match?: unknown; expiresAt?: Date } | undefined;
  let approvalRequestId: mongoose.Types.ObjectId | undefined;
  let anyFailed = false;
  let failureMsg: string | undefined;

  for (let i = startStepIndex; i < steps.length; i++) {
    const rawStep = steps[i];
    const step = normalizeWorkflowStep(rawStep);
    const stepStarted = Date.now();

    if (mode === "dry_run") {
      stepResults.push(await simulateStep(rawStep, i, workflow.tenantId, vars));
      continue;
    }

    try {
      if (step.kind === "action") {
        const res = await runSingleActionStep(step.action, step.args, {
          tenantId: workflow.tenantId,
          runId,
          stepIndex: i,
          actorId,
          workflowName: workflow.name,
          vars,
          session: opts.session,
          afterCommit: opts.afterCommit,
        });
        stepResults.push({
          index: i,
          type: step.action,
          kind: "action",
          status: "success",
          input: interpolateArgs(step.args, vars),
          output: res.output,
          message: res.message,
          durationMs: Date.now() - stepStarted,
        });
        continue;
      }

      if (step.kind === "approval") {
        if (!step.policyKey) throw new Error("Approval step requires policyKey");
        const docRef = resolveDocRef(step.args ?? {}, vars);
        const res = await createApprovalRequestForPolicy({
          tenantId: workflow.tenantId,
          policyKey: step.policyKey,
          requestedBy: actorId,
          context: vars,
          workflowRunId: runId,
          workflowStepIndex: i,
          docType: docRef.docType || undefined,
          docId: docRef.docId || undefined,
          subjectLabel: String(step.args?.subjectLabel ?? workflow.name),
          session: opts.session,
        });

        if (res.autoApproved) {
          stepResults.push({
            index: i,
            type: `approval:${step.policyKey}`,
            kind: "approval",
            status: "success",
            input: { policyKey: step.policyKey },
            output: { autoApproved: true },
            message: `Auto-approved (no matching policy level for "${step.policyKey}")`,
            durationMs: Date.now() - stepStarted,
          });
          continue;
        }

        approvalRequestId = res.request?._id as mongoose.Types.ObjectId;
        pausedStatus = WORKFLOW_RUN_STATUS.WAITING_APPROVAL;
        pausedAtIndex = i;
        stepResults.push({
          index: i,
          type: `approval:${step.policyKey}`,
          kind: "approval",
          status: "waiting",
          input: { policyKey: step.policyKey },
          output: { approvalRequestId: String(approvalRequestId) },
          message: `Waiting for approval under policy "${step.policyKey}"`,
          durationMs: Date.now() - stepStarted,
        });
        break;
      }

      if (step.kind === "agent") {
        if (!step.agentId) throw new Error("Agent step requires agentId");
        const proposalOwner = mongoose.Types.ObjectId.isValid(actorId)
          ? new mongoose.Types.ObjectId(actorId)
          : workflow.createdBy;
        const propDocs = await AiActionProposal.create(
          [
            {
              tenantId: workflow.tenantId,
              userId: proposalOwner,
              module: String(step.args?.module ?? workflow.entity ?? "platform").toLowerCase(),
              actionType: AI_ACTION_TYPE.CREATE_DOC,
              params: {
                agentId: step.agentId,
                workflowId: String(workflow._id),
                workflowRunId: String(runId),
                ...(step.args ?? {}),
              },
              preview: {
                agentId: step.agentId,
                workflowName: workflow.name,
                trigger: opts.trigger,
                payload: opts.payload,
              },
              status: AI_ACTION_STATUS.PROPOSED,
              expiresAt: new Date(Date.now() + 7 * 86_400_000),
            },
          ],
          { session: opts.session ?? undefined },
        );
        stepResults.push({
          index: i,
          type: `agent:${step.agentId}`,
          kind: "agent",
          status: "success",
          input: { agentId: step.agentId },
          output: { proposalId: String(propDocs[0]._id) },
          message: `Agent "${step.agentId}" proposal queued for inbox review`,
          durationMs: Date.now() - stepStarted,
        });
        continue;
      }

      // kind === "wait"
      if (!step.until.event) throw new Error("Wait step requires an event key");
      const expiresAt = step.timeoutMs ? new Date(Date.now() + step.timeoutMs) : undefined;
      waitUntil = { event: step.until.event, ...(step.until.match ? { match: step.until.match } : {}), ...(expiresAt ? { expiresAt } : {}) };
      pausedStatus = WORKFLOW_RUN_STATUS.WAITING_EVENT;
      pausedAtIndex = i;
      stepResults.push({
        index: i,
        type: `wait:${step.until.event}`,
        kind: "wait",
        status: "waiting",
        input: { until: step.until },
        message: `Paused waiting for event "${step.until.event}"`,
        durationMs: Date.now() - stepStarted,
      });
      break;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Workflow step failed";
      stepResults.push({
        index: i,
        type: step.kind === "action" ? step.action : step.kind,
        kind: step.kind,
        status: "failed",
        error: msg,
        message: msg,
        durationMs: Date.now() - stepStarted,
      });
      anyFailed = true;
      failureMsg = msg;
      break;
    }
  }

  if (mode === "dry_run") {
    return { runId, status: WORKFLOW_RUN_STATUS.DRY_RUN, conditionsMet: true, stepResults };
  }

  const ranSuccess = stepResults.filter((r) => r.status === "success").length;
  const finalStatus: WorkflowRunStatus = pausedStatus
    ? pausedStatus
    : anyFailed
      ? ranSuccess > 0
        ? WORKFLOW_RUN_STATUS.PARTIAL
        : WORKFLOW_RUN_STATUS.FAILED
      : WORKFLOW_RUN_STATUS.SUCCESS;
  const isTerminal = !pausedStatus;

  if (opts.existingRun) {
    await WorkflowRun.updateOne(
      { _id: opts.existingRun._id, tenantId: workflow.tenantId },
      {
        $set: {
          status: finalStatus,
          currentStepIndex: pausedStatus ? pausedAtIndex : steps.length,
          varsSnapshot: vars,
          waitUntil: waitUntil ?? null,
          ...(approvalRequestId ? { approvalRequestId } : {}),
          stepResults,
          ...(failureMsg ? { error: failureMsg } : { error: undefined }),
          ...(isTerminal ? { completedAt: new Date() } : {}),
        },
      },
      { session: opts.session ?? undefined },
    );
  } else {
    await WorkflowRun.create(
      [
        {
          _id: runId,
          tenantId: workflow.tenantId,
          workflowId: workflow._id,
          ...(workflow.key ? { workflowKey: workflow.key } : {}),
          workflowVersion: workflow.version,
          trigger: opts.trigger,
          ...(opts.triggerEventId ? { triggerEventId: opts.triggerEventId } : {}),
          executionMode: "live",
          status: finalStatus,
          conditionsMet: true,
          currentStepIndex: pausedStatus ? pausedAtIndex : steps.length,
          varsSnapshot: vars,
          ...(waitUntil ? { waitUntil } : {}),
          ...(approvalRequestId ? { approvalRequestId } : {}),
          stepResults,
          ...(failureMsg ? { error: failureMsg } : {}),
          ...(isTerminal ? { completedAt: new Date() } : {}),
        },
      ],
      { session: opts.session ?? undefined },
    );
    await Workflow.updateOne(
      { _id: workflow._id },
      { $set: { lastRunAt: new Date() }, $inc: { executionCount: 1 } },
      { session: opts.session ?? undefined },
    );
  }

  return {
    runId,
    status: finalStatus,
    conditionsMet: true,
    stepResults,
    ...(approvalRequestId ? { approvalRequestId } : {}),
    ...(failureMsg ? { error: failureMsg } : {}),
  };
}

export async function resumeWorkflowRun(input: {
  tenantId: string;
  runId: string;
  varsPatch?: Record<string, unknown>;
  resolvedMessage?: string;
  session?: ClientSession | null;
  afterCommit?: Array<() => Promise<void> | void>;
}): Promise<WorkflowExecutionOutput> {
  const run = await WorkflowRun.findOne({ _id: input.runId, tenantId: input.tenantId }).session(input.session ?? null);
  if (!run) throw new WorkflowError("RUN_NOT_FOUND", 404, `WorkflowRun "${input.runId}" not found.`);
  if (run.status !== WORKFLOW_RUN_STATUS.WAITING_APPROVAL && run.status !== WORKFLOW_RUN_STATUS.WAITING_EVENT) {
    throw new WorkflowError("RUN_NOT_PAUSED", 409, `WorkflowRun is "${run.status}" and cannot resume.`);
  }

  const wf = await Workflow.findOne({ _id: run.workflowId, tenantId: input.tenantId }).session(input.session ?? null);
  if (!wf) throw new WorkflowError("WORKFLOW_NOT_FOUND", 404, "Parent workflow not found.");

  const idx = run.currentStepIndex;
  if (run.stepResults?.[idx]) {
    run.stepResults[idx] = {
      ...run.stepResults[idx],
      status: "success",
      message: input.resolvedMessage ?? "Resumed",
    };
  }

  const mergedVars = {
    ...(run.varsSnapshot ?? {}),
    ...(input.varsPatch ?? {}),
  };

  return executeUnifiedWorkflow(wf, {
    payload: (mergedVars.payload as Record<string, unknown>) ?? {},
    trigger: run.trigger,
    triggerEventId: run.triggerEventId,
    userId: String(wf.createdBy),
    vars: mergedVars,
    startStepIndex: idx + 1,
    existingRun: run,
    executionMode: "live",
    session: input.session,
    afterCommit: input.afterCommit,
  });
}

export async function decideAndResumeApproval(input: {
  tenantId: string;
  requestId: string;
  userId: string;
  userRole?: string;
  decision: "approved" | "rejected";
  note?: string;
  session?: ClientSession | null;
}) {
  const outcome = await decideApprovalRequest(input);
  let workflowResult: WorkflowExecutionOutput | null = null;

  if (outcome.resolved && outcome.request.status === "approved" && outcome.request.workflowRunId) {
    workflowResult = await resumeWorkflowRun({
      tenantId: input.tenantId,
      runId: String(outcome.request.workflowRunId),
      varsPatch: { approval: { requestId: String(outcome.request._id), decision: "approved", decidedBy: input.userId } },
      resolvedMessage: `Approved under policy "${outcome.request.policyKey}"`,
      session: input.session,
    });
  }

  return { ...outcome, workflowResult };
}

export async function dispatchWorkflowEvent(
  tenantId: string,
  eventKey: string,
  payload: Record<string, unknown>,
  opts?: { triggerEventId?: string; session?: ClientSession | null; afterCommit?: Array<() => Promise<void> | void> },
): Promise<{ matched: number; ran: number; resumed: number }> {
  // 1. Resume any waiting_event runs matching this event key
  const waitingRuns = await WorkflowRun.find({
    tenantId,
    status: WORKFLOW_RUN_STATUS.WAITING_EVENT,
    "waitUntil.event": eventKey,
  })
    .session(opts?.session ?? null)
    .lean();

  let resumed = 0;
  for (const wRun of waitingRuns) {
    const vars = buildWorkflowVars(payload, { prev: wRun.varsSnapshot });
    if (wRun.waitUntil?.match && !evaluateJsonLogic(wRun.waitUntil.match, vars)) {
      continue;
    }
    try {
      await resumeWorkflowRun({
        tenantId,
        runId: String(wRun._id),
        varsPatch: { resumeEvent: { eventKey, payload } },
        resolvedMessage: `Matched event "${eventKey}"`,
        session: opts?.session,
        afterCommit: opts?.afterCommit,
      });
      resumed += 1;
    } catch {
      // Non-fatal per workflow run
    }
  }

  // 2. Match live (or enabled legacy studio) workflows subscribed to eventKey
  const workflows = await Workflow.find({
    tenantId,
    $and: [
      {
        $or: [
          { status: WORKFLOW_STATUS.LIVE },
          {
            enabled: true,
            status: { $nin: [WORKFLOW_STATUS.DRAFT, WORKFLOW_STATUS.PAUSED, WORKFLOW_STATUS.TESTING] },
          },
        ],
      },
      { $or: [{ "trigger.event": eventKey }, { triggerType: "event", eventKey }] },
    ],
  }).session(opts?.session ?? null);

  let ran = 0;
  for (const wf of workflows) {
    try {
      await executeUnifiedWorkflow(wf, {
        payload,
        trigger: `event:${eventKey}`,
        triggerEventId: opts?.triggerEventId,
        session: opts?.session,
        afterCommit: opts?.afterCommit,
      });
      ran += 1;
    } catch {
      // Run failure already persisted or isolated
    }
  }

  return { matched: workflows.length, ran, resumed };
}

export async function dryRunReplayWorkflow(
  workflow: IWorkflow,
  opts: {
    tenantId: string;
    events?: Array<{ _id?: unknown; eventKey?: string; payload: Record<string, unknown>; createdAt?: Date | string }>;
    limit?: number;
  },
): Promise<DryRunReplayReport> {
  const eventKey = resolveTriggerEventKey(workflow);
  const maxEvents = Math.min(Math.max(1, opts.limit ?? 20), 20);

  let sourceEvents = opts.events;
  if (!sourceEvents) {
    if (!eventKey) {
      sourceEvents = [];
    } else {
      sourceEvents = await AiEvent.find({
        tenantId: opts.tenantId,
        stream: "business",
        eventKey,
      })
        .sort({ createdAt: -1 })
        .limit(maxEvents)
        .lean<Array<{ _id: unknown; eventKey: string; payload: Record<string, unknown>; createdAt: Date }>>();
    }
  } else {
    sourceEvents = sourceEvents.slice(0, maxEvents);
  }

  const simulations: DryRunEventSimulation[] = [];
  for (const ev of sourceEvents) {
    const key = ev.eventKey || eventKey || "manual";
    const sim = await executeUnifiedWorkflow(workflow, {
      payload: ev.payload ?? {},
      trigger: `dry_run:${key}`,
      triggerEventId: ev._id ? String(ev._id) : undefined,
      executionMode: "dry_run",
    });
    simulations.push({
      ...(ev._id ? { eventId: String(ev._id) } : {}),
      eventKey: key,
      ...(ev.createdAt ? { occurredAt: new Date(ev.createdAt).toISOString() } : {}),
      conditionsMet: sim.conditionsMet,
      wouldStatus: sim.status,
      stepResults: sim.stepResults,
    });
  }

  return {
    workflowId: String(workflow._id),
    workflowName: workflow.name,
    eventKey,
    replayedCount: simulations.length,
    matchedCount: simulations.filter((s) => s.conditionsMet).length,
    simulations,
  };
}
