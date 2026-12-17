import mongoose, { Schema, Document, Model } from "mongoose";

export interface IPayslipLine {
  code: string;
  kind: "earning" | "deduction" | "employer_contribution";
  amountMinor: number;
  baseMinor?: number;
  rate?: number;
  formula: string;
  schemeCode?: string;
  accountRole: string;
}

export interface IPayslip extends Document {
  tenantId: string;
  runId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  partyId?: mongoose.Types.ObjectId;
  orgUnitId?: mongoose.Types.ObjectId;
  workStateCode?: string;
  days: {
    calendar: number;
    payable: number;
    lop: number;
    present: number;
    leave: number;
  };
  lines: IPayslipLine[];
  wagesForPfMinor: number;
  wagesAddBackMinor: number;
  tax: {
    regime: "new" | "old";
    projectedAnnualTaxableMinor: number;
    annualTaxMinor: number;
    tdsThisMonthMinor: number;
    ytdTdsMinor: number;
  };
  grossMinor: number;
  deductionsMinor: number;
  employerMinor: number;
  netMinor: number;
  lopMinor: number;
  assumptions: string[];
  dims: {
    branchId?: string;
    departmentId?: string;
    costCenterId?: string;
    projectId?: string;
    segment?: string;
  };
  bankStatus?: "pending" | "queued" | "hold" | "paid" | "failed";
  createdAt: Date;
  updatedAt: Date;
}

const PayslipLineSchema = new Schema(
  {
    code: { type: String, required: true, trim: true },
    kind: {
      type: String,
      enum: ["earning", "deduction", "employer_contribution"],
      required: true,
    },
    amountMinor: { type: Number, required: true },
    baseMinor: { type: Number },
    rate: { type: Number },
    formula: { type: String, required: true },
    schemeCode: { type: String },
    accountRole: { type: String, required: true },
  },
  { _id: false },
);

const PayslipSchema = new Schema<IPayslip>(
  {
    tenantId: { type: String, required: true, index: true },
    runId: { type: Schema.Types.ObjectId, ref: "Payroll", required: true },
    employeeId: { type: Schema.Types.ObjectId, ref: "Employee", required: true },
    partyId: { type: Schema.Types.ObjectId, ref: "Party" },
    orgUnitId: { type: Schema.Types.ObjectId, ref: "OrgUnit" },
    workStateCode: { type: String, trim: true, uppercase: true },
    days: {
      calendar: { type: Number, required: true },
      payable: { type: Number, required: true },
      lop: { type: Number, required: true },
      present: { type: Number, required: true },
      leave: { type: Number, required: true },
    },
    lines: { type: [PayslipLineSchema], default: [] },
    wagesForPfMinor: { type: Number, required: true, default: 0 },
    wagesAddBackMinor: { type: Number, required: true, default: 0 },
    tax: {
      regime: { type: String, enum: ["new", "old"], default: "new" },
      projectedAnnualTaxableMinor: { type: Number, default: 0 },
      annualTaxMinor: { type: Number, default: 0 },
      tdsThisMonthMinor: { type: Number, default: 0 },
      ytdTdsMinor: { type: Number, default: 0 },
    },
    grossMinor: { type: Number, required: true, default: 0 },
    deductionsMinor: { type: Number, required: true, default: 0 },
    employerMinor: { type: Number, required: true, default: 0 },
    netMinor: { type: Number, required: true, default: 0 },
    lopMinor: { type: Number, required: true, default: 0 },
    assumptions: { type: [String], default: [] },
    dims: {
      branchId: { type: String },
      departmentId: { type: String },
      costCenterId: { type: String },
      projectId: { type: String },
      segment: { type: String },
    },
    bankStatus: { type: String, enum: ["pending", "queued", "hold", "paid", "failed"] },
  },
  { timestamps: true, collection: "payslips" },
);

PayslipSchema.index({ tenantId: 1, runId: 1, employeeId: 1 }, { unique: true });
PayslipSchema.index({ tenantId: 1, employeeId: 1, createdAt: -1 });

const Payslip: Model<IPayslip> =
  (mongoose.models.Payslip as Model<IPayslip>) ||
  mongoose.model<IPayslip>("Payslip", PayslipSchema);

export default Payslip;

