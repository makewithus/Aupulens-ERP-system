import mongoose, { Schema, type Document } from "mongoose";

export interface IJournalLine extends Document {
  tenantId: string;
  entityId: string | null;
  journalId: mongoose.Types.ObjectId;
  lineIndex: number;
  journalNumber: string;
  voucherType: string;
  origin: string;
  accountingDate: Date;
  fiscalYear: string;
  period: string;
  accountId: mongoose.Types.ObjectId;
  accountCode: string;
  accountClass: string;
  internalGroup: string;
  partyId: mongoose.Types.ObjectId | null;
  partyType: string | null;
  currency: string;
  debitMinor: number;
  creditMinor: number;
  netMinor: number;
  dimensions: Record<string, string>;
  dimsKey: string;
  sourceDocument: string | null;
  sourceId: mongoose.Types.ObjectId | null;
  label: string;
  taxId: mongoose.Types.ObjectId | null;
  postedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const isNonNegativeSafeInt = {
  validator: (v: number) => Number.isSafeInteger(v) && v >= 0,
  message: "Minor money amount must be a non-negative integer (paise)",
};

const isSafeInt = {
  validator: (v: number) => Number.isSafeInteger(v),
  message: "Minor money amount must be an integer (paise)",
};

const JournalLineSchema = new Schema<IJournalLine>(
  {
    tenantId: { type: String, required: true, index: true },
    entityId: { type: String, default: null },
    journalId: { type: Schema.Types.ObjectId, ref: "JournalEntry", required: true },
    lineIndex: {
      type: Number,
      required: true,
      validate: {
        validator: (v: number) => Number.isSafeInteger(v) && v >= 0,
        message: "lineIndex must be a non-negative integer",
      },
    },
    journalNumber: { type: String, trim: true, default: "" },
    voucherType: { type: String, trim: true, default: "journal" },
    origin: { type: String, trim: true, default: "manual" },
    accountingDate: { type: Date, required: true },
    fiscalYear: { type: String, required: true, trim: true },
    period: { type: String, required: true, trim: true },
    accountId: { type: Schema.Types.ObjectId, ref: "Account", required: true },
    accountCode: { type: String, trim: true, default: "" },
    accountClass: { type: String, trim: true, default: "" },
    internalGroup: { type: String, trim: true, default: "" },
    partyId: { type: Schema.Types.ObjectId, default: null },
    partyType: { type: String, default: null },
    currency: { type: String, trim: true, default: "INR" },
    debitMinor: { type: Number, required: true, default: 0, validate: isNonNegativeSafeInt },
    creditMinor: { type: Number, required: true, default: 0, validate: isNonNegativeSafeInt },
    netMinor: { type: Number, required: true, default: 0, validate: isSafeInt },
    dimensions: { type: Schema.Types.Mixed, default: {} },
    dimsKey: { type: String, required: true, default: "default" },
    sourceDocument: { type: String, default: null },
    sourceId: { type: Schema.Types.ObjectId, default: null },
    label: { type: String, default: "" },
    taxId: { type: Schema.Types.ObjectId, default: null },
    postedAt: { type: Date, default: Date.now },
  },
  {
    collection: "journal_lines",
    timestamps: true,
  },
);

// §66.5 + §37A compound indexes
JournalLineSchema.index({ tenantId: 1, journalId: 1, lineIndex: 1 }, { unique: true });
JournalLineSchema.index({ tenantId: 1, accountId: 1, accountingDate: 1, _id: 1 });
JournalLineSchema.index({ tenantId: 1, period: 1, accountId: 1 });
JournalLineSchema.index({ tenantId: 1, journalId: 1 });
JournalLineSchema.index({ tenantId: 1, origin: 1, sourceId: 1 });
JournalLineSchema.index({ tenantId: 1, partyId: 1, accountingDate: 1 });

const JournalLine =
  (mongoose.models.JournalLine as mongoose.Model<IJournalLine>) ||
  mongoose.model<IJournalLine>("JournalLine", JournalLineSchema);

export default JournalLine;

