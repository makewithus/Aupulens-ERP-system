import mongoose, { Schema, Document, Model } from "mongoose";
import {
  AI_ACTION_STATUS_VALUES,
  AI_ACTION_STATUS,
  AI_ACTION_TYPE_VALUES,
  type AiActionStatus,
  type AiActionType,
} from "@/lib/constants/statuses";

export interface IAiActionProposal extends Document {
  tenantId: string;
  /** The requesting user; absent when an agent raised the proposal on its own (PLT-10). */
  userId?: mongoose.Types.ObjectId;
  module: string;
  /** PLT-10: the registered agent that proposed it (lib/agents/registry.ts). */
  agentId?: string;
  subject?: { type: string; id: string; label: string };
  confidence?: number;
  decidedBy?: { id: string; name?: string };
  decidedAt?: Date;
  openedAt?: Date;
  humanReviewMs?: number;
  editCount?: number;
  lastError?: string;
  /** PLT-14: key of the apply request, so a repeated apply returns the same result. */
  applyKey?: string;
  actionType: AiActionType;
  params: Record<string, unknown>;
  preview: Record<string, unknown>;
  status: AiActionStatus;
  resultRef?: string;
  executedAt?: Date;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const AiActionProposalSchema: Schema<IAiActionProposal> = new Schema(
  {
    tenantId: { type: String, required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: "User" },
    module: { type: String, default: "finance" },
    agentId: { type: String },
    subject: { type: new Schema({ type: String, id: String, label: String }, { _id: false }), default: undefined },
    confidence: { type: Number, min: 0, max: 1 },
    decidedBy: { type: new Schema({ id: String, name: String }, { _id: false }), default: undefined },
    decidedAt: { type: Date },
    openedAt: { type: Date },
    humanReviewMs: { type: Number, min: 0 },
    editCount: { type: Number, min: 0 },
    lastError: { type: String },
    applyKey: { type: String },
    actionType: { type: String, enum: AI_ACTION_TYPE_VALUES, required: true },
    params: { type: Schema.Types.Mixed, default: {} },
    preview: { type: Schema.Types.Mixed, default: {} },
    status: { type: String, enum: AI_ACTION_STATUS_VALUES, default: AI_ACTION_STATUS.PROPOSED },
    resultRef: { type: String },
    executedAt: { type: Date },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

AiActionProposalSchema.index({ tenantId: 1, status: 1 });
AiActionProposalSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const AiActionProposal: Model<IAiActionProposal> =
  (mongoose.models.AiActionProposal as Model<IAiActionProposal>) ||
  mongoose.model<IAiActionProposal>("AiActionProposal", AiActionProposalSchema);

export default AiActionProposal;
