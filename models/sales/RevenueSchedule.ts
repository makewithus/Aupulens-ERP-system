import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * SAL-05 (Cross-module 07 pp. 3-4, 6): Subscription & deferred revenue recognition schedule (`revenue_schedules`).
 */
export interface IRevenueSchedulePeriod {
  _id?: mongoose.Types.ObjectId;
  periodLabel: string; // e.g. "2026-10"
  periodStart: Date;
  periodEnd: Date;
  amountMinor: number;
  journalEntryId?: mongoose.Types.ObjectId;
  recognisedAt?: Date;
}

export interface IRevenueSchedule extends Document {
  tenantId: string;
  subscriptionId?: mongoose.Types.ObjectId;
  invoiceId: mongoose.Types.ObjectId;
  lineId?: mongoose.Types.ObjectId;
  partyId?: mongoose.Types.ObjectId;
  customerId?: mongoose.Types.ObjectId;
  docNumber: string;
  recognition: "ratable" | "point_in_time";
  totalAmountMinor: number;
  recognisedAmountMinor: number;
  periods: IRevenueSchedulePeriod[];
  status: "active" | "completed" | "cancelled";
  createdAt: Date;
  updatedAt: Date;
}

const RevenueSchedulePeriodSchema = new Schema<IRevenueSchedulePeriod>(
  {
    periodLabel: { type: String, required: true },
    periodStart: { type: Date, required: true },
    periodEnd: { type: Date, required: true },
    amountMinor: { type: Number, required: true, min: 0 },
    journalEntryId: { type: Schema.Types.ObjectId, ref: "JournalEntry" },
    recognisedAt: { type: Date },
  },
  { _id: true },
);

const RevenueScheduleSchema = new Schema<IRevenueSchedule>(
  {
    tenantId: { type: String, required: true },
    subscriptionId: { type: Schema.Types.ObjectId, ref: "Subscription", index: true },
    invoiceId: { type: Schema.Types.ObjectId, ref: "SalesInvoice", required: true },
    lineId: { type: Schema.Types.ObjectId },
    partyId: { type: Schema.Types.ObjectId, ref: "Party", index: true },
    customerId: { type: Schema.Types.ObjectId, ref: "Customer" },
    docNumber: { type: String, required: true },
    recognition: { type: String, enum: ["ratable", "point_in_time"], default: "ratable" },
    totalAmountMinor: { type: Number, required: true, min: 0 },
    recognisedAmountMinor: { type: Number, required: true, default: 0, min: 0 },
    periods: { type: [RevenueSchedulePeriodSchema], default: [] },
    status: { type: String, enum: ["active", "completed", "cancelled"], default: "active" },
  },
  { collection: "revenue_schedules", timestamps: true },
);

RevenueScheduleSchema.index({ tenantId: 1, invoiceId: 1 }, { unique: true });
RevenueScheduleSchema.index({ tenantId: 1, status: 1, "periods.periodEnd": 1 });

const RevenueSchedule: Model<IRevenueSchedule> =
  (mongoose.models.RevenueSchedule as Model<IRevenueSchedule>) ||
  mongoose.model<IRevenueSchedule>("RevenueSchedule", RevenueScheduleSchema);

export default RevenueSchedule;

