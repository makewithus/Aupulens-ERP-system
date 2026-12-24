import mongoose, { Schema, Document, Model } from "mongoose";
import { DOCUMENT_ENGINES, type DocumentEngine } from "@/lib/platform/documentEngine";
import { JournalLineSchema, MonetarySummarySchema } from "../shared/FinanceBase";
import {
  PAYROLL_ACTIVE_STATUS_VALUES,
  PAYROLL_ALL_STATUS_VALUES,
  PAYROLL_STATUS,
  PAYROLL_STATUS_VALUES,
  type PayrollStatus,
} from "@/lib/constants/statuses";

export interface IPayrollLineItem {
  employeeId: mongoose.Types.ObjectId;
  employeeCode: string;
  employeeName: string;
  basic: number;
  hra: number;
  da: number;
  specialAllowance: number;
  grossSalary: number;
  deductions: {
    pf: number;
    esi: number;
    professionalTax: number;
    tds: number;
    otherDeductions: number;
    totalDeductions: number;
  };
  netSalary: number;
  daysWorked: number;
  daysAbsent: number;
  overtime: number;
  overtimeAmount: number;
  lossOfPay: number;
}

export interface IPayroll extends Document {
  tenantId: string;
  payrollCode: string;
  payrollPeriod: {
    month: number;
    year: number;
    startDate: Date;
    endDate: Date;
  };
  departmentId?: mongoose.Types.ObjectId;
  kernelMode?: boolean;
  /** I-31: the engine this run started on and finishes on. */
  engine?: DocumentEngine;
  assumePresent?: boolean;
  scope?: {
    orgUnitIds?: mongoose.Types.ObjectId[];
    employeeIds?: mongoose.Types.ObjectId[];
  };
  lineItems: IPayrollLineItem[];
  totals: {
    totalGross: number;
    totalDeductions: number;
    totalNet: number;
    totalOvertime: number;
    totalLOP: number;
    currency: string;
  };
  kernelTotals?: {
    grossMinor: number;
    deductionsMinor: number;
    employerMinor: number;
    netMinor: number;
    headcount: number;
  };
  schemeVersions?: Record<string, string>;
  status: string;
  inputsLockedAt?: Date;
  inputsLockedBy?: mongoose.Types.ObjectId;
  attendanceLockedAt?: Date;
  attendanceLockedBy?: mongoose.Types.ObjectId;
  computedAt?: Date;
  computedBy?: mongoose.Types.ObjectId;
  reviewedAt?: Date;
  reviewedBy?: mongoose.Types.ObjectId;
  approvedAt?: Date;
  approvedBy?: mongoose.Types.ObjectId;
  finalisedAt?: Date;
  finalisedBy?: mongoose.Types.ObjectId;
  paidAt?: Date;
  paidBy?: mongoose.Types.ObjectId;
  disbursedAt?: Date;
  disbursedBy?: mongoose.Types.ObjectId;
  disbursementRef?: string;
  bankFileRef?: string;
  journalEntryId?: mongoose.Types.ObjectId;
  salaryExpenseJournalId?: mongoose.Types.ObjectId;
  disbursementJournalId?: mongoose.Types.ObjectId;
  statutoryRemittanceJournalId?: mongoose.Types.ObjectId;
  notes?: string;
  chatter: Array<{
    authorId: mongoose.Types.ObjectId;
    body: string;
    type: "comment" | "notification";
    createdAt: Date;
  }>;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const PayrollLineItemSchema = new Schema(
  {
    employeeId: {
      type: Schema.Types.ObjectId,
      ref: "Employee",
      required: true,
    },
    employeeCode: { type: String, required: true },
    employeeName: { type: String, required: true },
    basic: { type: Number, default: 0 },
    hra: { type: Number, default: 0 },
    da: { type: Number, default: 0 },
    specialAllowance: { type: Number, default: 0 },
    grossSalary: { type: Number, default: 0 },
    deductions: {
      pf: { type: Number, default: 0 },
      esi: { type: Number, default: 0 },
      professionalTax: { type: Number, default: 0 },
      tds: { type: Number, default: 0 },
      otherDeductions: { type: Number, default: 0 },
      totalDeductions: { type: Number, default: 0 },
    },
    netSalary: { type: Number, default: 0 },
    daysWorked: { type: Number, default: 0 },
    daysAbsent: { type: Number, default: 0 },
    overtime: { type: Number, default: 0 },
    overtimeAmount: { type: Number, default: 0 },
    lossOfPay: { type: Number, default: 0 },
  },
  { _id: false },
);

const PayrollSchema = new Schema<IPayroll>(
  {
    tenantId: { type: String, required: true, index: true },
    payrollCode: { type: String, required: true, trim: true },
    payrollPeriod: {
      month: { type: Number, required: true, min: 1, max: 12 },
      year: { type: Number, required: true },
      startDate: { type: Date, required: true },
      endDate: { type: Date, required: true },
    },
    departmentId: { type: Schema.Types.ObjectId, ref: "Department" },
    kernelMode: { type: Boolean, default: false },
    engine: { type: String, enum: DOCUMENT_ENGINES },
    assumePresent: { type: Boolean, default: false },
    scope: {
      orgUnitIds: [{ type: Schema.Types.ObjectId, ref: "OrgUnit" }],
      employeeIds: [{ type: Schema.Types.ObjectId, ref: "Employee" }],
    },
    lineItems: [PayrollLineItemSchema],
    totals: {
      totalGross: { type: Number, default: 0 },
      totalDeductions: { type: Number, default: 0 },
      totalNet: { type: Number, default: 0 },
      totalOvertime: { type: Number, default: 0 },
      totalLOP: { type: Number, default: 0 },
      currency: { type: String, default: "INR" },
    },
    kernelTotals: {
      grossMinor: { type: Number },
      deductionsMinor: { type: Number },
      employerMinor: { type: Number },
      netMinor: { type: Number },
      headcount: { type: Number },
    },
    schemeVersions: { type: Schema.Types.Mixed },
    status: {
      type: String,
      enum: PAYROLL_ALL_STATUS_VALUES,
      default: PAYROLL_STATUS.DRAFT,
    },
    inputsLockedAt: { type: Date },
    inputsLockedBy: { type: Schema.Types.ObjectId, ref: "User" },
    attendanceLockedAt: { type: Date },
    attendanceLockedBy: { type: Schema.Types.ObjectId, ref: "User" },
    computedAt: { type: Date },
    computedBy: { type: Schema.Types.ObjectId, ref: "User" },
    reviewedAt: { type: Date },
    reviewedBy: { type: Schema.Types.ObjectId, ref: "User" },
    approvedAt: { type: Date },
    approvedBy: { type: Schema.Types.ObjectId, ref: "User" },
    finalisedAt: { type: Date },
    finalisedBy: { type: Schema.Types.ObjectId, ref: "User" },
    paidAt: { type: Date },
    paidBy: { type: Schema.Types.ObjectId, ref: "User" },
    disbursedAt: { type: Date },
    disbursedBy: { type: Schema.Types.ObjectId, ref: "User" },
    disbursementRef: { type: String },
    bankFileRef: { type: String },
    journalEntryId: { type: Schema.Types.ObjectId, ref: "JournalEntry" },
    salaryExpenseJournalId: {
      type: Schema.Types.ObjectId,
      ref: "JournalEntry",
    },
    disbursementJournalId: {
      type: Schema.Types.ObjectId,
      ref: "JournalEntry",
    },
    statutoryRemittanceJournalId: {
      type: Schema.Types.ObjectId,
      ref: "JournalEntry",
    },
    notes: { type: String },
    chatter: [
      {
        authorId: { type: Schema.Types.ObjectId, ref: "User" },
        body: String,
        type: {
          type: String,
          enum: ["comment", "notification"],
          default: "comment",
        },
        createdAt: { type: Date, default: Date.now },
      },
    ],
    createdBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true },
);

PayrollSchema.index({ tenantId: 1, payrollCode: 1 }, { unique: true });
PayrollSchema.index({
  tenantId: 1,
  "payrollPeriod.month": 1,
  "payrollPeriod.year": 1,
});
PayrollSchema.index({ tenantId: 1, status: 1 });
// One active run per month and department. Only kernel runs: older data may hold duplicates that would stop the index from building.
PayrollSchema.index(
  { tenantId: 1, "payrollPeriod.year": 1, "payrollPeriod.month": 1, departmentId: 1 },
  { unique: true, name: "one_active_payroll_run", partialFilterExpression: { kernelMode: true, status: { $in: PAYROLL_ACTIVE_STATUS_VALUES } } },
);

const Payroll: Model<IPayroll> =
  (mongoose.models.Payroll as Model<IPayroll>) ||
  mongoose.model<IPayroll>("Payroll", PayrollSchema);

export default Payroll;
