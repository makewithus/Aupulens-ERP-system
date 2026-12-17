import mongoose, { Schema, type Model } from "mongoose";

/**
 * §67.18.1 (GT-TAX-01, Guard I-24): Tax notices, scrutiny, appeals under protest & DRC-03 settlements (`tax_cases`).
 */
export interface ITaxCase {
  _id: mongoose.Types.ObjectId;
  tenantId: string;
  caseNumber: string;
  authority: "GST" | "INCOME_TAX";
  periodLabel: string;
  noticeType: "scrutiny" | "scn" | "demand_order";
  taxMinor: number;
  interestMinor: number;
  penaltyMinor: number;
  probableTaxMinor: number;
  probableInterestMinor: number;
  probablePenaltyMinor: number;
  contingentMinor: number;
  preDepositMinor: number;
  drc03PaidMinor: number;
  refundReceivableMinor: number;
  stage: "open" | "appealed" | "settled" | "won" | "lost";
  replyDueDate?: Date;
  notes?: string;
  journalIds: mongoose.Types.ObjectId[];
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

const TaxCaseSchema = new Schema<ITaxCase>(
  {
    tenantId: { type: String, required: true, index: true },
    caseNumber: { type: String, required: true, trim: true },
    authority: { type: String, enum: ["GST", "INCOME_TAX"], required: true },
    periodLabel: { type: String, required: true, trim: true },
    noticeType: { type: String, enum: ["scrutiny", "scn", "demand_order"], required: true },
    taxMinor: { type: Number, required: true, min: 0 },
    interestMinor: { type: Number, default: 0, min: 0 },
    penaltyMinor: { type: Number, default: 0, min: 0 },
    probableTaxMinor: { type: Number, default: 0, min: 0 },
    probableInterestMinor: { type: Number, default: 0, min: 0 },
    probablePenaltyMinor: { type: Number, default: 0, min: 0 },
    contingentMinor: { type: Number, default: 0, min: 0 },
    preDepositMinor: { type: Number, default: 0, min: 0 },
    drc03PaidMinor: { type: Number, default: 0, min: 0 },
    refundReceivableMinor: { type: Number, default: 0, min: 0 },
    stage: { type: String, enum: ["open", "appealed", "settled", "won", "lost"], default: "open", required: true },
    replyDueDate: { type: Date },
    notes: { type: String, trim: true },
    journalIds: { type: [Schema.Types.ObjectId], ref: "JournalEntry", default: [] },
    createdBy: { type: String, required: true },
  },
  { collection: "tax_cases", timestamps: true },
);

TaxCaseSchema.index({ tenantId: 1, caseNumber: 1 }, { unique: true });
TaxCaseSchema.index({ tenantId: 1, stage: 1, replyDueDate: 1 });

const TaxCase: Model<ITaxCase> =
  (mongoose.models.TaxCase as Model<ITaxCase>) ||
  mongoose.model<ITaxCase>("TaxCase", TaxCaseSchema);

export default TaxCase;

