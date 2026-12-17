import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * PRA-02 (PRD §70.8.1, Tech Guide p. 70): India statutory compliance calendar obligations
 * (TDS deposit 7th, GSTR-1 11th, PF & ESI 15th, GSTR-3B 20th, Advance tax quarterly 15th,
 * TDS 26Q/24Q quarterly) with holiday roll-forward rules.
 */

export const COMPLIANCE_OBLIGATION_STATUSES = ["upcoming", "at_risk", "ready", "filed", "overdue"] as const;
export type ComplianceObligationStatus = (typeof COMPLIANCE_OBLIGATION_STATUSES)[number];

export interface IComplianceCalendarEntry extends Document {
  tenantId: string;
  country: string;
  obligationKey: string;
  taxType: string;
  returnType: string;
  sectionOrRule: string;
  periodKey: string;
  dueDate: Date;
  nominalDueDate: Date;
  holidayAdjusted: boolean;
  status: ComplianceObligationStatus;
  readyAt?: Date;
  filedAt?: Date;
  workpaperRef?: string;
  attentionRaisedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const ComplianceCalendarEntrySchema = new Schema<IComplianceCalendarEntry>(
  {
    tenantId: { type: String, required: true, index: true },
    country: { type: String, default: "IN" },
    obligationKey: { type: String, required: true },
    taxType: { type: String, required: true },
    returnType: { type: String, required: true },
    sectionOrRule: { type: String, required: true },
    periodKey: { type: String, required: true },
    dueDate: { type: Date, required: true, index: true },
    nominalDueDate: { type: Date, required: true },
    holidayAdjusted: { type: Boolean, default: false },
    status: { type: String, enum: COMPLIANCE_OBLIGATION_STATUSES, default: "upcoming" },
    readyAt: { type: Date },
    filedAt: { type: Date },
    workpaperRef: { type: String },
    attentionRaisedAt: { type: Date },
  },
  { collection: "compliance_calendar", timestamps: true },
);

ComplianceCalendarEntrySchema.index({ tenantId: 1, obligationKey: 1, periodKey: 1 }, { unique: true });

const ComplianceCalendarEntry: Model<IComplianceCalendarEntry> =
  (mongoose.models.ComplianceCalendarEntry as Model<IComplianceCalendarEntry>) ||
  mongoose.model<IComplianceCalendarEntry>("ComplianceCalendarEntry", ComplianceCalendarEntrySchema);

export default ComplianceCalendarEntry;

