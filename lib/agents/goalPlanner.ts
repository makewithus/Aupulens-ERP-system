import connectDB from "@/lib/db";
import AgentTask, { type IAgentTask } from "@/models/ai/AgentTask";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import {
  approveAgentTaskPlan,
  createAgentTask,
  registerTaskStepHandler,
  rejectAgentTaskPlan,
  resumeAgentTask,
  stepAgentTask,
} from "@/lib/agents/taskExecutor";
import { getCloseCockpit, generateCloseProposals } from "@/lib/agents/closeManager";
import { scanAndProposeCollections } from "@/lib/agents/arCollector";
import { checkTenantBooksHealth } from "@/lib/platform/monitoring";
import { raiseAttention } from "@/lib/agents/proposals";
import { AI_ATTENTION_STATUS } from "@/lib/constants/statuses";
import type { KernelActor } from "@/lib/kernel/types";

let handlersRegistered = false;

/**
 * Registers durable W6 goal-planner step handlers once per server runtime.
 * Side-effecting workflows always include an explicit `w6.wait_human` checkpoint
 * before advancing to execution steps (`S6-EXP-02`/`S6-EXP-03`).
 */
export function ensureW6TaskHandlersRegistered(): void {
  if (handlersRegistered) return;
  handlersRegistered = true;

  registerTaskStepHandler("w6.check_books_health", async (_step, task) => {
    const res = await checkTenantBooksHealth(task.tenantId);
    const failedChecks = Object.keys(res.failures ?? {});
    return {
      ok: true,
      output: { ok: failedChecks.length === 0, failedChecks },
    };
  });

  registerTaskStepHandler("w6.check_close_readiness", async (_step, task) => {
    const cockpit = await getCloseCockpit(task.tenantId, { refresh: true });
    return {
      ok: true,
      output: {
        period: cockpit.readiness?.period,
        score: cockpit.readiness?.readiness?.score,
        hardBlockers: cockpit.readiness?.readiness?.hardBlockers,
      },
    };
  });

  registerTaskStepHandler("w6.generate_close_proposals", async (_step, task) => {
    const now = new Date();
    const res = await generateCloseProposals(
      task.tenantId,
      now.getUTCFullYear(),
      now.getUTCMonth() + 1,
      task.requestedBy ? String(task.requestedBy) : undefined,
    );
    return { ok: true, output: res };
  });

  registerTaskStepHandler("w6.scan_collections", async (_step, task) => {
    const res = await scanAndProposeCollections(task.tenantId);
    return {
      ok: true,
      output: {
        scannedInvoices: res.scannedInvoices,
        reminderProposalsCreated: res.reminderProposalsCreated,
        creditHoldProposalsCreated: res.creditHoldProposalsCreated,
        skippedDisputedCount: res.skippedDisputed.length,
      },
    };
  });

  registerTaskStepHandler("w6.wait_human", async (step, task) => {
    const item = await raiseAttention({
      tenantId: task.tenantId,
      agentId: "task-agent",
      kind: "approval",
      severity: "warn",
      dedupeKey: `task-checkpoint:${task._id}:${step.stepId}`,
      title: `Goal checkpoint: ${step.title}`,
      why: `Goal "${task.goal}" paused at checkpoint "${step.title}" awaiting human sign-off to resume.`,
      subject: { type: "AgentTask", id: String(task._id), label: task.goal },
      assignee: { role: "finance" },
    });
    return {
      ok: true,
      waitingHuman: true,
      output: { checkpointItemId: String(item._id), pausedAt: step.stepId },
    };
  });
}

export interface PlannedStepSpec {
  stepId: string;
  title: string;
  kind: string;
  tool?: string;
  args?: Record<string, unknown>;
}

/**
 * Deterministically decomposes a natural-language Finance goal into explicit auditable steps.
 * Plan starts in `awaiting_plan_approval` / `draft` so nothing runs until a person approves (`D45`).
 */
export function buildGoalPlan(goal: string): PlannedStepSpec[] {
  const g = goal.toLowerCase();

  if (/close|month[-\s]?end|year[-\s]?end|period\s+lock/i.test(g)) {
    return [
      { stepId: "step-1", title: "Run close readiness & AI-13 domain checks", kind: "w6.check_close_readiness", tool: "close.readiness" },
      { stepId: "step-2", title: "Flag unposted drafts and due depreciation", kind: "w6.generate_close_proposals", tool: "close.proposals" },
      { stepId: "step-3", title: "Human sign-off before two-person period lock", kind: "w6.wait_human" },
      { stepId: "step-4", title: "Verify post-close books health invariants", kind: "w6.check_books_health", tool: "books.health" },
    ];
  }

  if (/collect|receivable|overdue|dunning|ar\b/i.test(g)) {
    return [
      { stepId: "step-1", title: "Scan overdue non-disputed invoices & draft reminders", kind: "w6.scan_collections", tool: "collections.scan" },
      { stepId: "step-2", title: "Human review of drafted customer reminders & holds", kind: "w6.wait_human" },
      { stepId: "step-3", title: "Confirm books health post-review", kind: "w6.check_books_health", tool: "books.health" },
    ];
  }

  return [
    { stepId: "step-1", title: "Run INV-1..10 books health check", kind: "w6.check_books_health", tool: "books.health" },
    { stepId: "step-2", title: "Human review before executing next action", kind: "w6.wait_human" },
    { stepId: "step-3", title: "Complete goal verification step", kind: "noop" },
  ];
}

export async function planAndCreateGoalTask(input: {
  tenantId: string;
  goal: string;
  requestedBy?: string;
  maxSteps?: number;
  maxActions?: number;
}): Promise<{ task: IAgentTask; attentionItemId: string }> {
  await connectDB();
  ensureW6TaskHandlersRegistered();

  const plan = buildGoalPlan(input.goal);
  const task = await createAgentTask({
    tenantId: input.tenantId,
    goal: input.goal.trim(),
    agentId: "task-agent",
    requestedBy: input.requestedBy,
    plan,
    ...(input.maxSteps || input.maxActions
      ? { budget: { ...(input.maxSteps ? { maxSteps: input.maxSteps } : {}), ...(input.maxActions ? { maxActions: input.maxActions } : {}) } }
      : {}),
  });

  const attentionItem = await raiseAttention({
    tenantId: input.tenantId,
    agentId: "task-agent",
    kind: "approval",
    severity: "warn",
    dedupeKey: `agent-task-plan:${task._id}`,
    title: `Approve multi-step plan: ${task.goal}`,
    why: `task-agent generated a ${plan.length}-step plan awaiting human approval before execution.`,
    subject: { type: "AgentTask", id: String(task._id), label: task.goal },
    assignee: { role: "finance" },
    evidence: plan.map((s) => ({ label: `${s.stepId}: ${s.title}`, ref: s.kind })),
  });

  await AgentTask.updateOne({ _id: task._id }, { $set: { attentionItemId: attentionItem._id } });
  return { task, attentionItemId: String(attentionItem._id) };
}

export async function decideGoalTask(input: {
  tenantId: string;
  taskId: string;
  actor: KernelActor;
  decision: "approve" | "reject" | "step" | "resume";
  reason?: string;
  runFirstStep?: boolean;
}): Promise<IAgentTask> {
  await connectDB();
  ensureW6TaskHandlersRegistered();

  if (input.decision === "approve") {
    let task = await approveAgentTaskPlan(input.tenantId, input.taskId, input.actor.id);
    await AiAttentionItem.updateMany(
      { tenantId: input.tenantId, dedupeKey: `task-agent:agent-task-plan:${input.taskId}`, state: "open" },
      { $set: { state: "done", status: AI_ATTENTION_STATUS.RESOLVED, resolvedAt: new Date() } },
    );
    if (input.runFirstStep) {
      task = await stepAgentTask(input.tenantId, input.taskId);
    }
    return task;
  }

  if (input.decision === "reject") {
    const task = await rejectAgentTaskPlan(input.tenantId, input.taskId, input.reason || "Rejected by reviewer");
    await AiAttentionItem.updateMany(
      { tenantId: input.tenantId, dedupeKey: `task-agent:agent-task-plan:${input.taskId}`, state: "open" },
      { $set: { state: "done", status: AI_ATTENTION_STATUS.RESOLVED, resolvedAt: new Date() } },
    );
    return task;
  }

  if (input.decision === "resume") {
    await AiAttentionItem.updateMany(
      {
        tenantId: input.tenantId,
        "subject.type": "AgentTask",
        "subject.id": String(input.taskId),
        state: "open",
      },
      { $set: { state: "done", status: AI_ATTENTION_STATUS.RESOLVED, resolvedAt: new Date() } },
    );
    await resumeAgentTask(input.tenantId, input.taskId);
    return stepAgentTask(input.tenantId, input.taskId);
  }

  return stepAgentTask(input.tenantId, input.taskId);
}
