import mongoose from "mongoose";
import connectDB from "@/lib/db";
import AgentTask, { type IAgentTask, type IAgentTaskBudget, type IAgentTaskStep } from "@/models/ai/AgentTask";
import AiAttentionItem from "@/models/ai/AiAttentionItem";
import { getAgent } from "@/lib/agents/registry";
import { AI_ATTENTION_PRIORITY, AI_ATTENTION_STATUS } from "@/lib/constants/statuses";

export interface TaskStepExecutionResult {
  ok: boolean;
  output?: unknown;
  waitingHuman?: boolean;
  proposalId?: string;
  tokensUsed?: number;
  error?: string;
}

export type TaskStepHandler = (step: IAgentTaskStep, task: IAgentTask) => Promise<TaskStepExecutionResult>;

const stepHandlers = new Map<string, TaskStepHandler>();

/** Registers a named step executor (e.g. `noop`, `tool`, `wait_human`, `w6_*`). */
export function registerTaskStepHandler(kind: string, handler: TaskStepHandler): void {
  stepHandlers.set(kind, handler);
}

registerTaskStepHandler("noop", async (step) => ({
  ok: true,
  output: { completedStep: step.stepId, title: step.title },
}));

registerTaskStepHandler("wait_human", async (step) => ({
  ok: true,
  waitingHuman: true,
  output: { pausedAt: step.stepId },
}));

export interface CreateAgentTaskInput {
  tenantId: string;
  goal: string;
  agentId?: string;
  requestedBy?: string;
  plan: Array<{ stepId: string; title: string; kind: string; tool?: string; args?: Record<string, unknown> }>;
  budget?: Partial<IAgentTaskBudget>;
}

/** Creates a durable AgentTask in `awaiting_plan_approval` and surfaces it in the Finance Inbox. */
export async function createAgentTask(input: CreateAgentTaskInput): Promise<IAgentTask> {
  await connectDB();
  const agent = getAgent(input.agentId ?? "task-agent");
  if (!agent) throw new Error(`Unknown task agent: ${input.agentId}`);

  const steps: IAgentTaskStep[] = input.plan.map((s) => ({
    stepId: s.stepId,
    title: s.title,
    kind: s.kind,
    tool: s.tool,
    args: s.args,
    status: "pending",
  }));

  const task = await AgentTask.create({
    tenantId: input.tenantId,
    goal: input.goal,
    agentId: agent.id,
    requestedBy: input.requestedBy && mongoose.isValidObjectId(input.requestedBy) ? new mongoose.Types.ObjectId(input.requestedBy) : undefined,
    state: "awaiting_plan_approval",
    planState: "draft",
    plan: steps,
    currentStepIndex: 0,
    budget: {
      maxSteps: input.budget?.maxSteps ?? Math.max(20, steps.length * 2),
      maxTokens: input.budget?.maxTokens ?? 100_000,
      maxActions: input.budget?.maxActions ?? 50,
      stepsUsed: 0,
      tokensUsed: 0,
      actionsUsed: 0,
    },
  });

  const item = await AiAttentionItem.create({
    tenantId: input.tenantId,
    workflowId: agent.id,
    kind: "approval",
    module: "finance",
    severity: "info",
    priority: AI_ATTENTION_PRIORITY.MEDIUM,
    state: "open",
    status: AI_ATTENTION_STATUS.OPEN,
    what: `Approve plan: ${input.goal}`,
    why: `${steps.length} planned step(s) ready for execution under budget`,
    subject: { type: "agent.task", id: String(task._id), label: input.goal },
    createdBy: { kind: "agent", id: agent.id },
    assignee: { role: "finance" },
    dedupeKey: `agent_task:${task._id}`,
  });

  task.attentionItemId = item._id as mongoose.Types.ObjectId;
  await task.save();
  return task;
}

/** Approves a task plan so the durable runner (or immediate step call) can execute steps. */
export async function approveAgentTaskPlan(tenantId: string, taskId: string, _actorId?: string): Promise<IAgentTask> {
  await connectDB();
  const task = await AgentTask.findOne({ _id: taskId, tenantId });
  if (!task) throw new Error(`AgentTask not found: ${taskId}`);
  if (task.state !== "awaiting_plan_approval" || task.planState !== "draft") {
    throw new Error(`AgentTask ${taskId} is not awaiting plan approval (${task.state}/${task.planState})`);
  }

  task.planState = "approved";
  task.state = task.plan.length === 0 ? "done" : "running";
  if (task.plan.length === 0) task.completedAt = new Date();
  await task.save();

  if (task.attentionItemId) {
    await AiAttentionItem.updateOne(
      { _id: task.attentionItemId, tenantId },
      { $set: { state: "done", status: AI_ATTENTION_STATUS.RESOLVED, resolvedAt: new Date() } },
    );
  }

  return task;
}

/** Rejects a task plan and closes its linked Inbox item cleanly. */
export async function rejectAgentTaskPlan(tenantId: string, taskId: string, reason = "Rejected by reviewer"): Promise<IAgentTask> {
  await connectDB();
  const task = await AgentTask.findOne({ _id: taskId, tenantId });
  if (!task) throw new Error(`AgentTask not found: ${taskId}`);

  task.planState = "rejected";
  task.state = "cancelled";
  task.error = reason;
  await task.save();

  if (task.attentionItemId) {
    await AiAttentionItem.updateOne(
      { _id: task.attentionItemId, tenantId },
      { $set: { state: "done", status: AI_ATTENTION_STATUS.DISMISSED, resolvedAt: new Date() } },
    );
  }

  return task;
}

/** Resumes a task paused on `waiting_human` back into `running`. */
export async function resumeAgentTask(tenantId: string, taskId: string): Promise<IAgentTask> {
  await connectDB();
  const task = await AgentTask.findOne({ _id: taskId, tenantId });
  if (!task) throw new Error(`AgentTask not found: ${taskId}`);
  if (task.state !== "waiting_human") {
    throw new Error(`AgentTask ${taskId} is not waiting_human (${task.state})`);
  }
  task.state = "running";
  await task.save();
  return task;
}

/** Executes ONE next step of an approved `running` AgentTask and persists progress durably. */
export async function stepAgentTask(tenantId: string, taskId: string): Promise<IAgentTask> {
  await connectDB();
  const task = await AgentTask.findOne({ _id: taskId, tenantId });
  if (!task) throw new Error(`AgentTask not found: ${taskId}`);
  if (task.planState !== "approved" || task.state !== "running") {
    return task;
  }

  if (task.currentStepIndex >= task.plan.length) {
    task.state = "done";
    task.completedAt = new Date();
    await task.save();
    return task;
  }

  if (
    task.budget.stepsUsed >= task.budget.maxSteps ||
    task.budget.actionsUsed >= task.budget.maxActions ||
    task.budget.tokensUsed >= task.budget.maxTokens
  ) {
    task.state = "failed";
    task.error = "TASK_BUDGET_EXCEEDED";
    await task.save();
    return task;
  }

  const step = task.plan[task.currentStepIndex];
  const { isKilled } = await import("@/lib/agents/proactive/killSwitches");
  const kill = await isKilled(task.tenantId, { agentId: task.agentId, actionClass: step.kind });
  if (kill.killed) {
    task.state = "waiting_human";
    task.error = `PAUSED_BY_KILL_SWITCH:${kill.scope}:${kill.targetKey}`;
    await task.save();
    return task;
  }

  step.status = "running";
  step.startedAt = new Date();
  await task.save();

  const handler = stepHandlers.get(step.kind);
  if (!handler) {
    step.status = "failed";
    step.error = `No step handler registered for kind "${step.kind}"`;
    step.completedAt = new Date();
    task.state = "failed";
    task.error = step.error;
    await task.save();
    return task;
  }

  try {
    const out = await handler(step, task);
    task.budget.stepsUsed += 1;
    task.budget.actionsUsed += 1;
    task.budget.tokensUsed += out.tokensUsed ?? 0;

    if (!out.ok) {
      step.status = "failed";
      step.error = out.error ?? "Step failed";
      step.completedAt = new Date();
      task.state = "failed";
      task.error = step.error;
      await task.save();
      return task;
    }

    step.status = "done";
    step.result = out.output;
    if (out.proposalId && mongoose.isValidObjectId(out.proposalId)) {
      step.proposalId = new mongoose.Types.ObjectId(out.proposalId);
    }
    step.completedAt = new Date();
    task.currentStepIndex += 1;

    if (out.waitingHuman) {
      task.state = "waiting_human";
    } else if (task.currentStepIndex >= task.plan.length) {
      task.state = "done";
      task.completedAt = new Date();
    }
    await task.save();
    return task;
  } catch (err) {
    step.status = "failed";
    step.error = err instanceof Error ? err.message : String(err);
    step.completedAt = new Date();
    task.state = "failed";
    task.error = step.error;
    await task.save();
    return task;
  }
}

/** Scheduler entrypoint (`agent-task-runner`): advances approved running AgentTasks within budget. */
export async function runDueAgentTasks(options: { tenantId?: string; maxStepsTotal?: number } = {}) {
  await connectDB();
  const maxSteps = options.maxStepsTotal ?? 25;
  const query: Record<string, unknown> = { state: "running", planState: "approved" };
  if (options.tenantId) query.tenantId = options.tenantId;

  let processed = 0;
  let completed = 0;
  let failed = 0;
  let waitingHuman = 0;

  while (processed < maxSteps) {
    const candidates = await AgentTask.find(query).sort({ updatedAt: 1 }).limit(10).lean<Array<{ _id: mongoose.Types.ObjectId; tenantId: string }>>();
    if (candidates.length === 0) break;
    let progressed = 0;
    for (const c of candidates) {
      if (processed >= maxSteps) break;
      const updated = await stepAgentTask(c.tenantId, String(c._id));
      processed += 1;
      progressed += 1;
      if (updated.state === "done") completed += 1;
      else if (updated.state === "failed") failed += 1;
      else if (updated.state === "waiting_human") waitingHuman += 1;
    }
    if (progressed === 0) break;
  }

  return { processed, completed, failed, waitingHuman };
}

