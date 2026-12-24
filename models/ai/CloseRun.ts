import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * PRA-03..05 (PRD §70.8.2): Close orchestration state machine (`open` -> `preparing` ->
 * `ready_for_review` -> `soft_closed` -> `closed` -> `locked`) and task graph per entity/period.
 * Agents may only advance up to `ready_for_review`; `soft_closed`, `closed` and `locked` strictly
 * require a human actor (two-person SoD for `locked`).
 */

export const CLOSE_RUN_STATES = [
  "open",
  "preparing",
  "ready_for_review",
  "soft_closed",
  "closed",
  "locked",
] as const;
export type CloseRunState = (typeof CLOSE_RUN_STATES)[number];

export const CLOSE_TASK_STATUSES = ["pending", "in_progress", "done", "blocked", "escalated", "proposed"] as const;
export type CloseTaskStatus = (typeof CLOSE_TASK_STATUSES)[number];

export interface ICloseTask {
  taskId: string;
  dayOffset: number;
  label: string;
  ownerId?: string;
  dueDate: Date;
  dependsOn: string[];
  kind: "monthly" | "year_end";
  agentCanRun: boolean;
  status: CloseTaskStatus;
  proposalId?: mongoose.Types.ObjectId;
  attentionItemId?: mongoose.Types.ObjectId;
  evidenceRef?: string;
  note?: string;
  completedAt?: Date;
}

export interface ICloseRun extends Document {
  tenantId: string;
  entityKey: string;
  period: string; // "YYYY-MM"
  fiscalYear: number;
  month: number;
  isYearEnd: boolean;
  status: CloseRunState;
  tasks: ICloseTask[];
  /** SCR-04: what a person asked for on the Close page; absent on runs the scheduler opened. */
  goal?: { text: string; askedBy?: string; askedAt: Date };
  blockers: Array<{ code: string; label: string; ref?: string; domain?: string }>;
  closePack?: {
    trialBalanceTotalMinor?: number;
    statutoryReady?: boolean;
    managementReady?: boolean;
    varianceCount?: number;
    assembledAt?: Date;
  };
  readyForReviewAt?: Date;
  softClosedBy?: string;
  softClosedAt?: Date;
  closedBy?: string;
  closedAt?: Date;
  lockedBy?: string;
  lockedSecondApproverBy?: string;
  lockedAt?: Date;
  /** Pending/last two-person lock request (`PlatformApprovalRequest`, docType `finance.close_run`). */
  lockApprovalRequestId?: mongoose.Types.ObjectId;
  yearEndCloseJournalId?: mongoose.Types.ObjectId;
  lastOrchestratedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const CloseTaskSchema = new Schema<ICloseTask>(
  {
    taskId: { type: String, required: true },
    dayOffset: { type: Number, required: true },
    label: { type: String, required: true },
    ownerId: { type: String },
    dueDate: { type: Date, required: true },
    dependsOn: { type: [String], default: [] },
    kind: { type: String, enum: ["monthly", "year_end"], default: "monthly" },
    agentCanRun: { type: Boolean, default: true },
    status: { type: String, enum: CLOSE_TASK_STATUSES, default: "pending" },
    proposalId: { type: Schema.Types.ObjectId, ref: "AiActionProposal" },
    attentionItemId: { type: Schema.Types.ObjectId, ref: "AiAttentionItem" },
    evidenceRef: { type: String },
    note: { type: String },
    completedAt: { type: Date },
  },
  { _id: false },
);

const CloseRunSchema = new Schema<ICloseRun>(
  {
    tenantId: { type: String, required: true, index: true },
    entityKey: { type: String, default: "default" },
    period: { type: String, required: true },
    fiscalYear: { type: Number, required: true },
    month: { type: Number, required: true, min: 1, max: 12 },
    isYearEnd: { type: Boolean, default: false },
    status: { type: String, enum: CLOSE_RUN_STATES, default: "open" },
    tasks: { type: [CloseTaskSchema], default: [] },
    goal: { type: new Schema({ text: String, askedBy: String, askedAt: Date }, { _id: false }) },
    blockers: {
      type: [{ _id: false, code: String, label: String, ref: String, domain: String }],
      default: [],
    },
    closePack: { type: Schema.Types.Mixed },
    readyForReviewAt: { type: Date },
    softClosedBy: { type: String },
    softClosedAt: { type: Date },
    closedBy: { type: String },
    closedAt: { type: Date },
    lockedBy: { type: String },
    lockedSecondApproverBy: { type: String },
    lockedAt: { type: Date },
    lockApprovalRequestId: { type: Schema.Types.ObjectId, ref: "PlatformApprovalRequest" },
    yearEndCloseJournalId: { type: Schema.Types.ObjectId, ref: "JournalEntry" },
    lastOrchestratedAt: { type: Date },
  },
  { collection: "close_runs", timestamps: true },
);

CloseRunSchema.index({ tenantId: 1, entityKey: 1, period: 1 }, { unique: true });

const CloseRun: Model<ICloseRun> =
  (mongoose.models.CloseRun as Model<ICloseRun>) || mongoose.model<ICloseRun>("CloseRun", CloseRunSchema);

export default CloseRun;

