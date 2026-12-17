import mongoose, { Schema, type Document, type Model } from "mongoose";

export interface IOperationReport extends Document {
  tenantId: string;
  moId: mongoose.Types.ObjectId;
  operationSeq: number;
  workCentreId: mongoose.Types.ObjectId;
  goodQty: number;
  scrapQty: number;
  reworkQty: number;
  downtimeMinutes: number;
  downtimeReason?: string;
  machineHours: number;
  labourHours: number;
  overheadMinor: number;
  labourMinor: number;
  subcontractorMinor: number;
  subcontractBillId?: mongoose.Types.ObjectId;
  scrapValueMinor: number;
  journalEntryId?: mongoose.Types.ObjectId;
  reportedBy?: mongoose.Types.ObjectId;
  reportedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const OperationReportSchema = new Schema<IOperationReport>(
  {
    tenantId: { type: String, required: true, index: true },
    moId: { type: Schema.Types.ObjectId, ref: "ManufacturingOrder", required: true, index: true },
    operationSeq: { type: Number, required: true },
    workCentreId: { type: Schema.Types.ObjectId, ref: "WorkCentre", required: true },
    goodQty: { type: Number, default: 0, min: 0 },
    scrapQty: { type: Number, default: 0, min: 0 },
    reworkQty: { type: Number, default: 0, min: 0 },
    downtimeMinutes: { type: Number, default: 0, min: 0 },
    downtimeReason: { type: String, trim: true },
    machineHours: { type: Number, default: 0, min: 0 },
    labourHours: { type: Number, default: 0, min: 0 },
    overheadMinor: { type: Number, default: 0 },
    labourMinor: { type: Number, default: 0 },
    subcontractorMinor: { type: Number, default: 0 },
    subcontractBillId: { type: Schema.Types.ObjectId, ref: "Invoice" },
    scrapValueMinor: { type: Number, default: 0 },
    journalEntryId: { type: Schema.Types.ObjectId, ref: "JournalEntry" },
    reportedBy: { type: Schema.Types.ObjectId, ref: "User" },
    reportedAt: { type: Date, default: Date.now },
  },
  { timestamps: true, collection: "mfg_operation_reports" },
);

OperationReportSchema.index({ tenantId: 1, moId: 1, reportedAt: -1 });
OperationReportSchema.index({ tenantId: 1, workCentreId: 1, reportedAt: -1 });

const OperationReport: Model<IOperationReport> =
  (mongoose.models.OperationReport as Model<IOperationReport>) ||
  mongoose.model<IOperationReport>("OperationReport", OperationReportSchema);

export default OperationReport;

