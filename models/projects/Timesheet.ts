import mongoose, { Schema, type Document, type Model } from "mongoose";

export const TIMESHEET_STATES = ["draft", "submitted", "approved", "posted", "rejected"] as const;
export type TimesheetState = (typeof TIMESHEET_STATES)[number];

export interface ITimesheetEntry {
  workDate: Date;
  hours: number;
  billable: boolean;
  costRateMinor: number;
  costMinor: number;
  notes?: string;
}

export interface ITimesheet extends Document {
  tenantId: string;
  timesheetNumber: string;
  employeeId: mongoose.Types.ObjectId;
  userId?: mongoose.Types.ObjectId;
  projectId: mongoose.Types.ObjectId;
  taskId?: mongoose.Types.ObjectId;
  weekStart: string;
  entries: ITimesheetEntry[];
  totalHours: number;
  billableHours: number;
  costRateMinor: number;
  totalCostMinor: number;
  state: TimesheetState;
  approvedBy?: string;
  approvedAt?: Date;
  journalEntryId?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const TimesheetEntrySchema = new Schema<ITimesheetEntry>(
  {
    workDate: { type: Date, required: true },
    hours: { type: Number, required: true, min: 0 },
    billable: { type: Boolean, default: true },
    costRateMinor: { type: Number, required: true, min: 0 },
    costMinor: { type: Number, required: true, min: 0 },
    notes: { type: String },
  },
  { _id: false },
);

const TimesheetSchema = new Schema<ITimesheet>(
  {
    tenantId: { type: String, required: true, index: true },
    timesheetNumber: { type: String, required: true },
    employeeId: { type: Schema.Types.ObjectId, ref: "Employee", required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: "User" },
    projectId: { type: Schema.Types.ObjectId, ref: "Project", required: true, index: true },
    taskId: { type: Schema.Types.ObjectId, ref: "ProjectTask" },
    weekStart: { type: String, required: true },
    entries: { type: [TimesheetEntrySchema], default: [] },
    totalHours: { type: Number, default: 0, min: 0 },
    billableHours: { type: Number, default: 0, min: 0 },
    costRateMinor: { type: Number, default: 0, min: 0 },
    totalCostMinor: { type: Number, default: 0, min: 0 },
    state: { type: String, enum: TIMESHEET_STATES, default: "draft", index: true },
    approvedBy: { type: String },
    approvedAt: { type: Date },
    journalEntryId: { type: Schema.Types.ObjectId, ref: "JournalEntry" },
  },
  { timestamps: true },
);

TimesheetSchema.index({ tenantId: 1, timesheetNumber: 1 }, { unique: true });
TimesheetSchema.index({ tenantId: 1, projectId: 1, weekStart: 1 });

const Timesheet: Model<ITimesheet> =
  (mongoose.models.Timesheet as Model<ITimesheet>) ||
  mongoose.model<ITimesheet>("Timesheet", TimesheetSchema, "projects_timesheets");

export default Timesheet;

