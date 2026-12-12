import mongoose, { Model, Schema } from "mongoose";

/**
 * PLT-08 (CM03 pp. 10, 34): Platform-wide multi-level approval policies (`approval_policies`)
 * and runtime approval requests (`approval_requests`). Supports conditional levels (`when`),
 * role / user / manager routing, quorum (1 | "all"), and SLA escalation targets.
 */

export interface IApprovalPolicyLevel {
  level?: number;
  when?: unknown;
  approvers: {
    role?: string;
    userIds?: mongoose.Types.ObjectId[];
    manager?: "requester" | "department";
  };
  quorum: 1 | "all";
  label?: string;
}

export interface IPlatformApprovalPolicy extends mongoose.Document {
  tenantId: string;
  key: string;
  name: string;
  docType?: string;
  description?: string;
  levels: IApprovalPolicyLevel[];
  slaHours?: number;
  escalateTo?: { role: string };
  enabled: boolean;
  version: number;
  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const ApprovalPolicySchema = new Schema<IPlatformApprovalPolicy>(
  {
    tenantId: { type: String, required: true, index: true },
    key: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true },
    docType: { type: String },
    description: { type: String },
    levels: { type: [Schema.Types.Mixed], default: [] } as any,
    slaHours: { type: Number },
    escalateTo: { type: Schema.Types.Mixed },
    enabled: { type: Boolean, default: true },
    version: { type: Number, default: 1 },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  },
  { collection: "approval_policies", timestamps: true },
);

ApprovalPolicySchema.index({ tenantId: 1, key: 1 }, { unique: true });

export const PlatformApprovalPolicy: Model<IPlatformApprovalPolicy> =
  (mongoose.models.PlatformApprovalPolicy as Model<IPlatformApprovalPolicy>) ||
  mongoose.model<IPlatformApprovalPolicy>("PlatformApprovalPolicy", ApprovalPolicySchema);

export interface IApprovalDecisionRecord {
  level: number;
  userId: string;
  decision: "approved" | "rejected";
  note?: string;
  decidedAt: Date;
}

export interface IPlatformApprovalRequest extends mongoose.Document {
  tenantId: string;
  policyKey: string;
  policyId: mongoose.Types.ObjectId;
  workflowRunId?: mongoose.Types.ObjectId;
  workflowStepIndex?: number;
  docType?: string;
  docId?: string;
  subjectLabel?: string;
  requestedBy: string;
  currentLevel: number;
  totalLevels: number;
  matchedLevels: IApprovalPolicyLevel[];
  approverIds: string[];
  approverRole?: string;
  quorum: 1 | "all";
  decisions: IApprovalDecisionRecord[];
  status: "pending" | "approved" | "rejected" | "escalated" | "expired";
  dueAt?: Date;
  escalatedAt?: Date;
  escalatedToRole?: string;
  contextSnapshot?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

const ApprovalRequestSchema = new Schema<IPlatformApprovalRequest>(
  {
    tenantId: { type: String, required: true, index: true },
    policyKey: { type: String, required: true },
    policyId: { type: Schema.Types.ObjectId, ref: "PlatformApprovalPolicy", required: true },
    workflowRunId: { type: Schema.Types.ObjectId, ref: "WorkflowRun", index: true },
    workflowStepIndex: { type: Number },
    docType: { type: String },
    docId: { type: String },
    subjectLabel: { type: String },
    requestedBy: { type: String, required: true },
    currentLevel: { type: Number, default: 0 },
    totalLevels: { type: Number, default: 1 },
    matchedLevels: { type: [Schema.Types.Mixed], default: [] } as any,
    approverIds: { type: [String], default: [] },
    approverRole: { type: String },
    quorum: { type: Schema.Types.Mixed, default: 1 },
    decisions: { type: [Schema.Types.Mixed], default: [] } as any,
    status: {
      type: String,
      enum: ["pending", "approved", "rejected", "escalated", "expired"],
      default: "pending",
    },
    dueAt: { type: Date },
    escalatedAt: { type: Date },
    escalatedToRole: { type: String },
    contextSnapshot: { type: Schema.Types.Mixed },
  },
  { collection: "approval_requests", timestamps: true },
);

ApprovalRequestSchema.index({ tenantId: 1, status: 1, dueAt: 1 });
ApprovalRequestSchema.index({ tenantId: 1, docType: 1, docId: 1, status: 1 });

export const PlatformApprovalRequest: Model<IPlatformApprovalRequest> =
  (mongoose.models.PlatformApprovalRequest as Model<IPlatformApprovalRequest>) ||
  mongoose.model<IPlatformApprovalRequest>("PlatformApprovalRequest", ApprovalRequestSchema);

export default PlatformApprovalPolicy;

