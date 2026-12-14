import mongoose, { Schema, Document, Model } from "mongoose";

/**
 * S6-EXP-05 / AGT-03 (Tech Guide pp. 46, 59; D49): durable vendor+description coding memory.
 * Tracks approved coding decisions and human edits per vendor. After TEACH_MODE_MIN_EDITS (5)
 * consistent overrides, triggers a PostingRule suggestion proposal for controller sign-off.
 */
export interface ICodingMemory extends Document {
  tenantId: string;
  partnerKey: string;
  partnerLabel?: string;
  descriptionHash: string;
  descriptionSample?: string;
  accountId: mongoose.Types.ObjectId;
  accountCode?: string;
  accountName?: string;
  tdsSection?: string;
  hsnSacCode?: string;
  count: number;
  teachEditCount: number;
  autoApprovePattern: boolean;
  promotedRuleProposalId?: mongoose.Types.ObjectId;
  promotedPostingRuleId?: mongoose.Types.ObjectId;
  lastUsed: Date;
  createdAt: Date;
  updatedAt: Date;
}

const CodingMemorySchema = new Schema<ICodingMemory>(
  {
    tenantId: { type: String, required: true, index: true },
    partnerKey: { type: String, required: true, trim: true },
    partnerLabel: { type: String, trim: true },
    descriptionHash: { type: String, required: true, trim: true },
    descriptionSample: { type: String, trim: true },
    accountId: { type: Schema.Types.ObjectId, ref: "Account", required: true },
    accountCode: { type: String, trim: true },
    accountName: { type: String, trim: true },
    tdsSection: { type: String, trim: true },
    hsnSacCode: { type: String, trim: true },
    count: { type: Number, default: 1, min: 0 },
    teachEditCount: { type: Number, default: 0, min: 0 },
    autoApprovePattern: { type: Boolean, default: false },
    promotedRuleProposalId: { type: Schema.Types.ObjectId, ref: "AiActionProposal" },
    promotedPostingRuleId: { type: Schema.Types.ObjectId, ref: "PostingRule" },
    lastUsed: { type: Date, default: Date.now },
  },
  { timestamps: true, collection: "coding_memories" },
);

CodingMemorySchema.index({ tenantId: 1, partnerKey: 1, descriptionHash: 1 }, { unique: true });

const CodingMemory: Model<ICodingMemory> =
  (mongoose.models.CodingMemory as Model<ICodingMemory>) ||
  mongoose.model<ICodingMemory>("CodingMemory", CodingMemorySchema);

export default CodingMemory;

