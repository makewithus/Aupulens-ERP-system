import mongoose, { Model, Schema } from "mongoose";

/**
 * PLT-08 (CM03 p. 10): One durable execution of a Workflow in `workflow_runs`.
 * Tracks workflow version, trigger source, per-step input/output/error, and
 * durable pause state for `waiting_approval` / `waiting_event`.
 */

export const WORKFLOW_RUN_STATUS = {
  RUNNING: "running",
  WAITING_APPROVAL: "waiting_approval",
  WAITING_EVENT: "waiting_event",
  SUCCESS: "success",
  FAILED: "failed",
  PARTIAL: "partial", // some steps ran, one failed
  SKIPPED: "skipped", // conditions not met
  DRY_RUN: "dry_run",
} as const;

export type WorkflowRunStatus =
  (typeof WORKFLOW_RUN_STATUS)[keyof typeof WORKFLOW_RUN_STATUS];

export interface IWorkflowStepResult {
  index: number;
  type: string;
  kind?: "action" | "approval" | "agent" | "wait";
  status: "success" | "failed" | "skipped" | "waiting" | "simulated";
  message?: string;
  input?: Record<string, unknown>;
  output?: unknown;
  error?: string;
  durationMs?: number;
}

export interface IWorkflowRun extends mongoose.Document {
  tenantId: string;
  workflowId: mongoose.Types.ObjectId;
  workflowKey?: string;
  workflowVersion: number;
  trigger: string; // "manual" | "event:<key>"
  triggerEventId?: string;
  executionMode: "live" | "dry_run";
  status: WorkflowRunStatus;
  conditionsMet: boolean;
  currentStepIndex: number;
  varsSnapshot?: Record<string, unknown>;
  waitUntil?: { event?: string; match?: unknown; expiresAt?: Date };
  approvalRequestId?: mongoose.Types.ObjectId;
  stepResults: IWorkflowStepResult[];
  error?: string;
  completedAt?: Date;
  createdAt: Date;
}

const WorkflowRunSchema = new Schema<IWorkflowRun>(
  {
    tenantId: { type: String, required: true, index: true },
    workflowId: { type: Schema.Types.ObjectId, ref: "Workflow", required: true, index: true },
    workflowKey: { type: String },
    workflowVersion: { type: Number, default: 1 },
    trigger: { type: String, default: "manual" },
    triggerEventId: { type: String },
    executionMode: { type: String, enum: ["live", "dry_run"], default: "live" },
    status: { type: String, enum: Object.values(WORKFLOW_RUN_STATUS), required: true },
    conditionsMet: { type: Boolean, default: true },
    currentStepIndex: { type: Number, default: 0 },
    varsSnapshot: { type: Schema.Types.Mixed },
    waitUntil: { type: Schema.Types.Mixed },
    approvalRequestId: { type: Schema.Types.ObjectId, ref: "PlatformApprovalRequest" },
    stepResults: { type: [Schema.Types.Mixed], default: [] } as any,
    error: { type: String },
    completedAt: { type: Date },
  },
  { collection: "workflow_runs", timestamps: { createdAt: true, updatedAt: true } },
);

WorkflowRunSchema.index({ tenantId: 1, workflowId: 1, createdAt: -1 });
WorkflowRunSchema.index({ tenantId: 1, status: 1, "waitUntil.event": 1 });

const WorkflowRun: Model<IWorkflowRun> =
  (mongoose.models.WorkflowRun as Model<IWorkflowRun>) ||
  mongoose.model<IWorkflowRun>("WorkflowRun", WorkflowRunSchema);

export default WorkflowRun;
