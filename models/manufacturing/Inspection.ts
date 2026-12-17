import mongoose, { Schema, type Document, type Model } from "mongoose";

export interface IInspection extends Document {
  tenantId: string;
  docType: "mfg.production_order" | "inventory.transfer";
  docId: mongoose.Types.ObjectId;
  itemId?: mongoose.Types.ObjectId;
  lotId?: mongoose.Types.ObjectId;
  checklist: Array<{ check: string; passed: boolean; measured?: string; notes?: string }>;
  overallResult: "pending" | "passed" | "failed" | "rework";
  inspectedBy?: mongoose.Types.ObjectId;
  inspectedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const InspectionSchema = new Schema<IInspection>(
  {
    tenantId: { type: String, required: true, index: true },
    docType: { type: String, enum: ["mfg.production_order", "inventory.transfer"], required: true },
    docId: { type: Schema.Types.ObjectId, required: true, index: true },
    itemId: { type: Schema.Types.ObjectId },
    lotId: { type: Schema.Types.ObjectId },
    checklist: [
      {
        check: { type: String, required: true },
        passed: { type: Boolean, required: true },
        measured: { type: String },
        notes: { type: String },
      },
    ],
    overallResult: { type: String, enum: ["pending", "passed", "failed", "rework"], default: "pending" },
    inspectedBy: { type: Schema.Types.ObjectId, ref: "User" },
    inspectedAt: { type: Date },
  },
  { timestamps: true, collection: "mfg_inspections" },
);

InspectionSchema.index({ tenantId: 1, docType: 1, docId: 1 });

const Inspection: Model<IInspection> =
  (mongoose.models.Inspection as Model<IInspection>) ||
  mongoose.model<IInspection>("Inspection", InspectionSchema);

export default Inspection;

