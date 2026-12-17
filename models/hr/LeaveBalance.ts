import mongoose, { Schema, Document, Model } from "mongoose";

export interface ILeaveBalance extends Document {
  tenantId: string;
  employeeId: mongoose.Types.ObjectId;
  leaveType: "casual" | "sick" | "earned" | "unpaid";
  year: number;
  opening: number;
  accrued: number;
  taken: number;
  encashed: number;
  lapsed: number;
  createdAt: Date;
  updatedAt: Date;
}

const LeaveBalanceSchema = new Schema<ILeaveBalance>(
  {
    tenantId: { type: String, required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: "Employee", required: true },
    leaveType: {
      type: String,
      enum: ["casual", "sick", "earned", "unpaid"],
      required: true,
    },
    year: { type: Number, required: true },
    opening: { type: Number, default: 0 },
    accrued: { type: Number, default: 0 },
    taken: { type: Number, default: 0 },
    encashed: { type: Number, default: 0 },
    lapsed: { type: Number, default: 0 },
  },
  { timestamps: true, collection: "leave_balances" },
);

LeaveBalanceSchema.index(
  { tenantId: 1, employeeId: 1, leaveType: 1, year: 1 },
  { unique: true },
);

const LeaveBalance: Model<ILeaveBalance> =
  (mongoose.models.LeaveBalance as Model<ILeaveBalance>) ||
  mongoose.model<ILeaveBalance>("LeaveBalance", LeaveBalanceSchema);

export default LeaveBalance;

