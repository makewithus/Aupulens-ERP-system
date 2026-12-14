import mongoose, { Schema, Document, Model } from "mongoose";

export const AGENT_TASK_STATES = [
  "planning",
  "awaiting_plan_approval",
  "running",
  "waiting_human",
  "done",
  "cancelled",
  "failed",
] as const;
export type AgentTaskState = (typeof AGENT_TASK_STATES)[number];

export const AGENT_TASK_PLAN_STATES = ["draft", "approved", "rejected"] as const;
export type AgentTaskPlanState = (typeof AGENT_TASK_PLAN_STATES)[number];

export const AGENT_TASK_STEP_STATES = ["pending", "running", "done", "failed", "skipped"] as const;
export type AgentTaskStepState = (typeof AGENT_TASK_STEP_STATES)[number];

export interface IAgentTaskStep {
  stepId: string;
  title: string;
  kind: string;
  tool?: string;
  args?: Record<string, unknown>;
  status: AgentTaskStepState;
  proposalId?: mongoose.Types.ObjectId;
  result?: unknown;
  error?: string;
  startedAt?: Date;
  completedAt?: Date;
}

export interface IAgentTaskBudget {
  maxSteps: number;
  maxTokens: number;
  maxActions: number;
  stepsUsed: number;
  tokensUsed: number;
  actionsUsed: number;
}

export interface IAgentTask extends Document {
  tenantId: string;
  goal: string;
  agentId: string;
  requestedBy?: mongoose.Types.ObjectId;
  state: AgentTaskState;
  planState: AgentTaskPlanState;
  plan: IAgentTaskStep[];
  currentStepIndex: number;
  budget: IAgentTaskBudget;
  checkpointProposalId?: mongoose.Types.ObjectId;
  attentionItemId?: mongoose.Types.ObjectId;
  error?: string;
  completedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const AgentTaskStepSchema = new Schema<IAgentTaskStep>(
  {
    stepId: { type: String, required: true },
    title: { type: String, required: true },
    kind: { type: String, required: true },
    tool: { type: String },
    args: { type: Schema.Types.Mixed },
    status: { type: String, enum: AGENT_TASK_STEP_STATES, default: "pending" },
    proposalId: { type: Schema.Types.ObjectId, ref: "AiActionProposal" },
    result: { type: Schema.Types.Mixed },
    error: { type: String },
    startedAt: { type: Date },
    completedAt: { type: Date },
  },
  { _id: false },
);

const AgentTaskBudgetSchema = new Schema<IAgentTaskBudget>(
  {
    maxSteps: { type: Number, default: 20 },
    maxTokens: { type: Number, default: 100_000 },
    maxActions: { type: Number, default: 50 },
    stepsUsed: { type: Number, default: 0 },
    tokensUsed: { type: Number, default: 0 },
    actionsUsed: { type: Number, default: 0 },
  },
  { _id: false },
);

const AgentTaskSchema = new Schema<IAgentTask>(
  {
    tenantId: { type: String, required: true, index: true },
    goal: { type: String, required: true, trim: true },
    agentId: { type: String, default: "task-agent", index: true },
    requestedBy: { type: Schema.Types.ObjectId, ref: "User" },
    state: { type: String, enum: AGENT_TASK_STATES, default: "awaiting_plan_approval", index: true },
    planState: { type: String, enum: AGENT_TASK_PLAN_STATES, default: "draft" },
    plan: { type: [AgentTaskStepSchema], default: [] },
    currentStepIndex: { type: Number, default: 0 },
    budget: { type: AgentTaskBudgetSchema, default: () => ({ maxSteps: 20, maxTokens: 100_000, maxActions: 50, stepsUsed: 0, tokensUsed: 0, actionsUsed: 0 }) },
    checkpointProposalId: { type: Schema.Types.ObjectId, ref: "AiActionProposal" },
    attentionItemId: { type: Schema.Types.ObjectId, ref: "AiAttentionItem" },
    error: { type: String },
    completedAt: { type: Date },
  },
  { timestamps: true, collection: "agent_tasks" },
);

AgentTaskSchema.index({ tenantId: 1, state: 1, updatedAt: 1 });

const AgentTask: Model<IAgentTask> =
  (mongoose.models.AgentTask as Model<IAgentTask>) ||
  mongoose.model<IAgentTask>("AgentTask", AgentTaskSchema);

export default AgentTask;

