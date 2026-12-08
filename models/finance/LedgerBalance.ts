import mongoose, { Schema, type Document } from "mongoose";

export interface ILedgerBalance extends Document {
  tenantId: string;
  entityId: string | null;
  accountId: mongoose.Types.ObjectId;
  accountCode: string;
  accountClass: string;
  fiscalYear: string;
  period: string;
  dimsKey: string;
  currency: string;
  debitMinor: number;
  creditMinor: number;
  netMinor: number;
  lineCount: number;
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

const LedgerBalanceSchema = new Schema<ILedgerBalance>(
  {
    tenantId: { type: String, required: true, index: true },
    entityId: { type: String, default: null },
    accountId: { type: Schema.Types.ObjectId, ref: "Account", required: true },
    accountCode: { type: String, trim: true, default: "" },
    accountClass: { type: String, trim: true, default: "" },
    fiscalYear: { type: String, required: true, trim: true },
    period: { type: String, required: true, trim: true },
    dimsKey: { type: String, required: true, default: "default" },
    currency: { type: String, required: true, trim: true, default: "INR" },
    debitMinor: { type: Number, required: true, default: 0, validate: isNonNegativeSafeInt },
    creditMinor: { type: Number, required: true, default: 0, validate: isNonNegativeSafeInt },
    netMinor: { type: Number, required: true, default: 0, validate: isSafeInt },
    lineCount: {
      type: Number,
      required: true,
      default: 0,
      validate: {
        validator: (v: number) => Number.isSafeInteger(v) && v >= 0,
        message: "lineCount must be a non-negative integer",
      },
    },
  },
  {
    collection: "ledger_balances",
    timestamps: true,
  },
);

// §66.5 + §37A compound indexes
LedgerBalanceSchema.index(
  { tenantId: 1, entityId: 1, accountId: 1, period: 1, dimsKey: 1, currency: 1 },
  { unique: true },
);
LedgerBalanceSchema.index({ tenantId: 1, period: 1, accountId: 1 });
LedgerBalanceSchema.index({ tenantId: 1, fiscalYear: 1, accountId: 1 });

const LedgerBalance =
  (mongoose.models.LedgerBalance as mongoose.Model<ILedgerBalance>) ||
  mongoose.model<ILedgerBalance>("LedgerBalance", LedgerBalanceSchema);

export default LedgerBalance;

