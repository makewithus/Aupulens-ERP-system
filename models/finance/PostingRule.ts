import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * LED-03 / LED-04 (FTG pp. 33, 36, 40): versioned declarative posting rule stored in `posting_rules`.
 * Platform defaults use `tenantId: "*"`; a tenant override wins at the same or higher active version.
 */
export type RuleJournalCode = "GEN" | "SAL" | "PUR" | "BNK" | "CSH" | "INV" | "PAY" | "DEP" | "CLS" | "MFG" | "LOG" | "PRJ";

export interface PostingRuleAccountRef {
  byRole?: string;
  byCode?: string;
  fromPayload?: string;
}

export interface PostingRuleLineSpec {
  side: "D" | "C";
  account: PostingRuleAccountRef;
  amount: string;
  foreach?: string;
  when?: string;
  partner?: string;
  dims?: string;
  tax?: string;
  label: string;
}

export interface IPostingRule extends Document {
  tenantId: string;
  eventType: string;
  version: number;
  active: boolean;
  when?: string;
  journal: RuleJournalCode;
  requiresApproval?: boolean;
  amountUnit?: "major" | "minor";
  lines: PostingRuleLineSpec[];
  createdAt: Date;
  updatedAt: Date;
}

const PostingRuleLineSchema = new Schema<PostingRuleLineSpec>(
  {
    side: { type: String, enum: ["D", "C"], required: true },
    account: {
      byRole: { type: String },
      byCode: { type: String },
      fromPayload: { type: String },
    },
    amount: { type: String, required: true },
    foreach: { type: String },
    when: { type: String },
    partner: { type: String },
    dims: { type: String },
    tax: { type: String },
    label: { type: String, required: true },
  },
  { _id: false },
);

const PostingRuleSchema = new Schema<IPostingRule>(
  {
    tenantId: { type: String, required: true },
    eventType: { type: String, required: true },
    version: { type: Number, required: true, min: 1 },
    active: { type: Boolean, default: true },
    when: { type: String },
    journal: {
      type: String,
      enum: ["GEN", "SAL", "PUR", "BNK", "CSH", "INV", "PAY", "DEP", "CLS", "MFG", "LOG", "PRJ"],
      required: true,
    },
    requiresApproval: { type: Boolean, default: false },
    amountUnit: { type: String, enum: ["major", "minor"], default: "major" },
    lines: { type: [PostingRuleLineSchema], required: true },
  },
  { collection: "posting_rules", timestamps: true },
);

PostingRuleSchema.index({ tenantId: 1, eventType: 1, active: 1, version: -1 });
PostingRuleSchema.index({ tenantId: 1, eventType: 1, version: 1 }, { unique: true });

const PostingRule: Model<IPostingRule> =
  (mongoose.models.PostingRule as Model<IPostingRule>) ||
  mongoose.model<IPostingRule>("PostingRule", PostingRuleSchema);

export default PostingRule;

