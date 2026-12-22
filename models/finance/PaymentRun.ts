import mongoose, { Schema, type Model } from "mongoose";

/**
 * §67.17 FIN-E01: MSME-first vendor payment batch (`payment_runs`).
 */
export interface IPaymentRunItem {
  _id?: mongoose.Types.ObjectId;
  billId: mongoose.Types.ObjectId;
  billNumber: string;
  partyId: mongoose.Types.ObjectId;
  partyName: string;
  isMsme: boolean;
  dueDate?: Date;
  /** Rupees leaving the bank. */
  amountMinor: number;
  /** Foreign bills only: the bill's currency, its amount in that currency and the bank's rate. */
  currencyId?: string;
  foreignAmountMinor?: number;
  paymentRate?: number;
  beneficiaryAccountMasked: string;
  beneficiaryAccountEncrypted?: string;
  beneficiaryIfsc: string;
  bankDetailsOverridden?: boolean;
  status: "pending" | "confirmed" | "rejected";
  rejectionReason?: string;
  journalId?: mongoose.Types.ObjectId;
}

export interface IPaymentRun {
  _id: mongoose.Types.ObjectId;
  tenantId: string;
  runNumber: string;
  bankAccountId: mongoose.Types.ObjectId;
  status: "draft" | "approved" | "exported" | "settled";
  totalMinor: number;
  items: IPaymentRunItem[];
  bankFileCsv?: string;
  createdBy: string;
  approvedBy?: string;
  approvedAt?: Date;
  settledAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const PaymentRunItemSchema = new Schema<IPaymentRunItem>(
  {
    billId: { type: Schema.Types.ObjectId, ref: "Invoice", required: true },
    billNumber: { type: String, required: true },
    partyId: { type: Schema.Types.ObjectId, required: true },
    partyName: { type: String, required: true },
    isMsme: { type: Boolean, default: false },
    dueDate: { type: Date },
    amountMinor: { type: Number, required: true, min: 1 },
    currencyId: { type: String },
    foreignAmountMinor: { type: Number },
    paymentRate: { type: Number },
    beneficiaryAccountMasked: { type: String, required: true },
    beneficiaryAccountEncrypted: { type: String },
    beneficiaryIfsc: { type: String, required: true },
    bankDetailsOverridden: { type: Boolean, default: false },
    status: { type: String, enum: ["pending", "confirmed", "rejected"], default: "pending" },
    rejectionReason: { type: String },
    journalId: { type: Schema.Types.ObjectId, ref: "JournalEntry" },
  },
  { _id: true },
);

const PaymentRunSchema = new Schema<IPaymentRun>(
  {
    tenantId: { type: String, required: true, index: true },
    runNumber: { type: String, required: true },
    bankAccountId: { type: Schema.Types.ObjectId, ref: "Account", required: true },
    status: { type: String, enum: ["draft", "approved", "exported", "settled"], default: "draft", required: true },
    totalMinor: { type: Number, default: 0 },
    items: { type: [PaymentRunItemSchema], default: [] },
    bankFileCsv: { type: String },
    createdBy: { type: String, required: true },
    approvedBy: { type: String },
    approvedAt: { type: Date },
    settledAt: { type: Date },
  },
  { collection: "payment_runs", timestamps: true },
);

PaymentRunSchema.index({ tenantId: 1, runNumber: 1 }, { unique: true });
PaymentRunSchema.index({ tenantId: 1, status: 1, createdAt: -1 });

const PaymentRun: Model<IPaymentRun> =
  (mongoose.models.PaymentRun as Model<IPaymentRun>) ||
  mongoose.model<IPaymentRun>("PaymentRun", PaymentRunSchema);

export default PaymentRun;

