import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * PRC-01 / PRC-06 (Cross-module 05 p. 2): Supplier OTIF, quality rejection, price index & lead-time scorecards (`supplier_scores`).
 */
export interface ISupplierScore extends Document {
  tenantId: string;
  partyId: mongoose.Types.ObjectId;
  period: string;
  otifPct: number;
  rejectPct: number;
  priceIndex: number;
  avgLeadTimeDays: number;
  totalPos: number;
  onTimeReceipts: number;
  inspectedQty: number;
  rejectedQty: number;
  totalSpendMinor: number;
  createdAt: Date;
  updatedAt: Date;
}

const SupplierScoreSchema = new Schema<ISupplierScore>(
  {
    tenantId: { type: String, required: true, index: true },
    partyId: { type: Schema.Types.ObjectId, required: true },
    period: { type: String, required: true, trim: true, default: "overall" },
    otifPct: { type: Number, default: 100, min: 0, max: 100 },
    rejectPct: { type: Number, default: 0, min: 0, max: 100 },
    priceIndex: { type: Number, default: 1, min: 0 },
    avgLeadTimeDays: { type: Number, default: 7, min: 0 },
    totalPos: { type: Number, default: 0, min: 0 },
    onTimeReceipts: { type: Number, default: 0, min: 0 },
    inspectedQty: { type: Number, default: 0, min: 0 },
    rejectedQty: { type: Number, default: 0, min: 0 },
    totalSpendMinor: { type: Number, default: 0, min: 0 },
  },
  { collection: "supplier_scores", timestamps: true },
);

SupplierScoreSchema.index({ tenantId: 1, partyId: 1, period: 1 }, { unique: true });

const SupplierScore: Model<ISupplierScore> =
  (mongoose.models.SupplierScore as Model<ISupplierScore>) ||
  mongoose.model<ISupplierScore>("SupplierScore", SupplierScoreSchema);

export default SupplierScore;

