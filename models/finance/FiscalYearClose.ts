import mongoose, { Schema, Document } from "mongoose";

/**
 * ACC-15 (PRD §66, D16.2): one row per tenant and Indian fiscal year ("2025-26") once it has been closed.
 * Written only by lib/accounting/yearEndClose.ts. While `status` is "closed", lib/accounting/posting.ts
 * refuses any posting dated in that year (AT-29); reopening (AT-30) keeps the row with status "reopened".
 */
export interface IFiscalYearClose extends Document {
  tenantId: string;
  fiscalYear: string;
  status: "closed" | "reopened";
  closingJournalId: mongoose.Types.ObjectId;
  closedBy?: mongoose.Types.ObjectId;
  closedAt: Date;
  reopenedBy?: mongoose.Types.ObjectId;
  reopenedAt?: Date;
  reopenReason?: string;
  reversalJournalId?: mongoose.Types.ObjectId;
  /** Every earlier close/reopen of this year, oldest first. */
  history: Array<{ action: "closed" | "reopened"; journalId?: mongoose.Types.ObjectId; by?: mongoose.Types.ObjectId; at: Date; reason?: string }>;
  createdAt: Date;
  updatedAt: Date;
}

const FiscalYearCloseSchema = new Schema<IFiscalYearClose>(
  {
    tenantId: { type: String, required: true },
    fiscalYear: { type: String, required: true, match: /^\d{4}-\d{2}$/ },
    status: { type: String, enum: ["closed", "reopened"], required: true },
    closingJournalId: { type: Schema.Types.ObjectId, ref: "JournalEntry", required: true },
    closedBy: { type: Schema.Types.ObjectId, ref: "User" },
    closedAt: { type: Date, required: true },
    reopenedBy: { type: Schema.Types.ObjectId, ref: "User" },
    reopenedAt: { type: Date },
    reopenReason: { type: String },
    reversalJournalId: { type: Schema.Types.ObjectId, ref: "JournalEntry" },
    history: [
      {
        _id: false,
        action: { type: String, enum: ["closed", "reopened"], required: true },
        journalId: { type: Schema.Types.ObjectId, ref: "JournalEntry" },
        by: { type: Schema.Types.ObjectId, ref: "User" },
        at: { type: Date, required: true },
        reason: { type: String },
      },
    ],
  },
  { timestamps: true },
);

FiscalYearCloseSchema.index({ tenantId: 1, fiscalYear: 1 }, { unique: true });
FiscalYearCloseSchema.index({ tenantId: 1, status: 1, fiscalYear: 1 });

const FiscalYearClose =
  (mongoose.models?.FiscalYearClose as mongoose.Model<IFiscalYearClose>) ||
  mongoose.model<IFiscalYearClose>("FiscalYearClose", FiscalYearCloseSchema);

export default FiscalYearClose;
