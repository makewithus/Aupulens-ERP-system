import mongoose, { Schema, type Document, type Model } from "mongoose";

export interface IWorkCentre extends Document {
  tenantId: string;
  code: string;
  name: string;
  orgUnitId?: mongoose.Types.ObjectId;
  capacityHoursPerDay: number;
  shiftsPerDay: number;
  hourlyOverheadRateMinor: number;
  hourlyLabourRateMinor: number;
  efficiencyPct: number;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const WorkCentreSchema = new Schema<IWorkCentre>(
  {
    tenantId: { type: String, required: true, index: true },
    code: { type: String, required: true, trim: true, uppercase: true },
    name: { type: String, required: true, trim: true },
    orgUnitId: { type: Schema.Types.ObjectId, ref: "OrgUnit" },
    capacityHoursPerDay: { type: Number, default: 8, min: 0 },
    shiftsPerDay: { type: Number, default: 1, min: 1 },
    hourlyOverheadRateMinor: { type: Number, default: 0, min: 0 },
    hourlyLabourRateMinor: { type: Number, default: 0, min: 0 },
    efficiencyPct: { type: Number, default: 100, min: 1, max: 200 },
    active: { type: Boolean, default: true },
  },
  { timestamps: true, collection: "mfg_work_centres" },
);

WorkCentreSchema.index({ tenantId: 1, code: 1 }, { unique: true });

const WorkCentre: Model<IWorkCentre> =
  (mongoose.models.WorkCentre as Model<IWorkCentre>) ||
  mongoose.model<IWorkCentre>("WorkCentre", WorkCentreSchema);

export default WorkCentre;

