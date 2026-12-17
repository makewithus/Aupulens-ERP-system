import mongoose, { Schema, type Model } from "mongoose";

/**
 * §67.17 FIN-E07: Shared cost allocation & recurring schedule (`allocation_schedules`).
 */
export interface IAllocationTarget {
  label: string;
  weight: number;
  dimensions: Record<string, string>;
}

export interface IAllocationSchedule {
  _id: mongoose.Types.ObjectId;
  tenantId: string;
  name: string;
  targetAccountId: mongoose.Types.ObjectId;
  offsetAccountId: mongoose.Types.ObjectId;
  driverType: "area" | "headcount" | "revenue" | "custom";
  frequency: "once" | "monthly" | "quarterly";
  targets: IAllocationTarget[];
  lastRunAt?: Date;
  lastJournalId?: mongoose.Types.ObjectId;
  active: boolean;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

const AllocationTargetSchema = new Schema<IAllocationTarget>(
  {
    label: { type: String, required: true, trim: true },
    weight: { type: Number, required: true, min: 0.0001 },
    dimensions: { type: Schema.Types.Mixed, default: {} },
  },
  { _id: false },
);

const AllocationScheduleSchema = new Schema<IAllocationSchedule>(
  {
    tenantId: { type: String, required: true, index: true },
    name: { type: String, required: true, trim: true },
    targetAccountId: { type: Schema.Types.ObjectId, ref: "Account", required: true },
    offsetAccountId: { type: Schema.Types.ObjectId, ref: "Account", required: true },
    driverType: { type: String, enum: ["area", "headcount", "revenue", "custom"], default: "custom" },
    frequency: { type: String, enum: ["once", "monthly", "quarterly"], default: "monthly" },
    targets: { type: [AllocationTargetSchema], default: [] },
    lastRunAt: { type: Date },
    lastJournalId: { type: Schema.Types.ObjectId, ref: "JournalEntry" },
    active: { type: Boolean, default: true },
    createdBy: { type: String, required: true },
  },
  { collection: "allocation_schedules", timestamps: true },
);

AllocationScheduleSchema.index({ tenantId: 1, name: 1 }, { unique: true });

const AllocationSchedule: Model<IAllocationSchedule> =
  (mongoose.models.AllocationSchedule as Model<IAllocationSchedule>) ||
  mongoose.model<IAllocationSchedule>("AllocationSchedule", AllocationScheduleSchema);

export default AllocationSchedule;

