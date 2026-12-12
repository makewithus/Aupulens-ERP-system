import mongoose, { Schema, Document, Model } from "mongoose";
import {
  AI_ATTENTION_PRIORITY_VALUES,
  AI_ATTENTION_STATUS_VALUES,
  AI_ATTENTION_STATUS,
  type AiAttentionPriority,
  type AiAttentionStatus,
} from "@/lib/constants/statuses";

/**
 * The Attention Engine's queue (Part 2.7) — every escalation from every AI
 * workflow lands here as one typed item. `dedupeKey` is how repeat escalations
 * of the same underlying condition collapse into one item instead of spamming
 * the queue; `autoResolve()` (lib/aiRuntime/attention/attentionEngine.ts)
 * closes an item when the condition that raised it is confirmed cleared.
 */

export interface IAiOneClickAction {
  label: string;
  tool: string;
  args: Record<string, unknown>;
}

/** PLT-10 (CM03 p. 12, D39a): the cross-module inbox shape, added beside the finance fields. */
export const ATTENTION_KINDS = ["proposal", "exception", "approval", "sla_breach", "anomaly"] as const;
export const ATTENTION_SEVERITIES = ["info", "warn", "critical"] as const;
export const ATTENTION_STATES = ["open", "snoozed", "done"] as const;
export type AttentionKind = (typeof ATTENTION_KINDS)[number];
export type AttentionSeverity = (typeof ATTENTION_SEVERITIES)[number];
export type AttentionState = (typeof ATTENTION_STATES)[number];

export interface IAiAttentionItem extends Document {
  tenantId: string;
  /** Finance workflow id, or the agent id for cross-module items. */
  workflowId: string;
  /** Absent for cross-module items raised outside an AiWorkflowRun (PLT-10). */
  runId?: mongoose.Types.ObjectId;
  kind: AttentionKind;
  module: string;
  subject?: { type: string; id: string; label: string };
  proposalId?: mongoose.Types.ObjectId;
  approvalRequestId?: mongoose.Types.ObjectId;
  severity?: AttentionSeverity;
  /** Paise. */
  amountMinor?: number;
  assignee?: { userId?: mongoose.Types.ObjectId; role?: string };
  state: AttentionState;
  snoozedUntil?: Date;
  createdBy?: { kind: string; id: string };
  priority: AiAttentionPriority;
  what: string;
  why: string;
  evidence: { kind: string; ref: string; label: string }[];
  proposedAction?: string;
  impactAmount?: number;
  owner?: mongoose.Types.ObjectId;
  due?: Date;
  oneClickActions: IAiOneClickAction[];
  status: AiAttentionStatus;
  dedupeKey: string;
  resolvedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const AiAttentionItemSchema: Schema<IAiAttentionItem> = new Schema(
  {
    tenantId: { type: String, required: true, index: true },
    workflowId: { type: String, required: true, index: true },
    runId: { type: Schema.Types.ObjectId, ref: "AiWorkflowRun" },
    kind: { type: String, enum: ATTENTION_KINDS, default: "exception" },
    module: { type: String, default: "finance" },
    subject: { type: new Schema({ type: String, id: String, label: String }, { _id: false }), default: undefined },
    proposalId: { type: Schema.Types.ObjectId, ref: "AiActionProposal" },
    approvalRequestId: { type: Schema.Types.ObjectId, ref: "PlatformApprovalRequest" },
    severity: { type: String, enum: ATTENTION_SEVERITIES },
    amountMinor: { type: Number },
    assignee: { type: new Schema({ userId: { type: Schema.Types.ObjectId, ref: "User" }, role: String }, { _id: false }), default: undefined },
    state: { type: String, enum: ATTENTION_STATES, default: "open" },
    snoozedUntil: { type: Date },
    createdBy: { type: new Schema({ kind: String, id: String }, { _id: false }), default: undefined },
    priority: { type: String, enum: AI_ATTENTION_PRIORITY_VALUES, required: true },
    what: { type: String, required: true },
    why: { type: String, required: true },
    evidence: {
      type: [{ kind: String, ref: String, label: String }],
      default: [],
    },
    proposedAction: { type: String },
    impactAmount: { type: Number },
    owner: { type: Schema.Types.ObjectId, ref: "User" },
    due: { type: Date },
    oneClickActions: {
      type: [{ label: String, tool: String, args: Schema.Types.Mixed }],
      default: [],
    },
    status: { type: String, enum: AI_ATTENTION_STATUS_VALUES, default: AI_ATTENTION_STATUS.OPEN },
    dedupeKey: { type: String, required: true },
    resolvedAt: { type: Date },
  },
  { timestamps: true },
);

AiAttentionItemSchema.index({ tenantId: 1, dedupeKey: 1 }, { unique: true });
AiAttentionItemSchema.index({ tenantId: 1, status: 1, priority: 1 });
AiAttentionItemSchema.index({ tenantId: 1, module: 1, state: 1, createdAt: -1 });

const AiAttentionItem: Model<IAiAttentionItem> =
  (mongoose.models.AiAttentionItem as Model<IAiAttentionItem>) ||
  mongoose.model<IAiAttentionItem>("AiAttentionItem", AiAttentionItemSchema);

export default AiAttentionItem;
