import mongoose, { Schema, Document, Model } from "mongoose";

export const PLATFORM_PAYMENT_STATUS = {
  CREATED: "created",
  AUTHORIZED: "authorized",
  CAPTURED: "captured",
  REFUNDED: "refunded",
  FAILED: "failed",
} as const;

export const PLATFORM_PAYMENT_STATUS_VALUES = Object.values(PLATFORM_PAYMENT_STATUS);
export type PlatformPaymentStatus =
  (typeof PLATFORM_PAYMENT_STATUS)[keyof typeof PLATFORM_PAYMENT_STATUS];

/**
 * PlatformPayment: Durable record of SaaS subscription payment transactions.
 * Completely separate from tenant accounting/sales invoices.
 */
export interface IPlatformPayment extends Document {
  tenantId: string;
  subscriptionId?: mongoose.Types.ObjectId;
  razorpayPaymentId: string;
  razorpayOrderId?: string;
  razorpaySubscriptionId?: string;
  amount: number;
  amountPaise: number;
  currency: string;
  status: PlatformPaymentStatus;
  method: string;
  idempotencyKey?: string;
  capturedAt?: Date;
  errorCode?: string;
  errorDescription?: string;
  metadata?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

const PlatformPaymentSchema = new Schema<IPlatformPayment>(
  {
    tenantId: { type: String, required: true, index: true },
    subscriptionId: { type: Schema.Types.ObjectId, ref: "PlatformSubscription", index: true },
    razorpayPaymentId: { type: String, required: true, unique: true },
    razorpayOrderId: { type: String, sparse: true, index: true },
    razorpaySubscriptionId: { type: String, sparse: true, index: true },
    amount: { type: Number, required: true, min: 0 },
    amountPaise: { type: Number, required: true, min: 0 },
    currency: { type: String, required: true, default: "INR", uppercase: true },
    status: {
      type: String,
      required: true,
      enum: PLATFORM_PAYMENT_STATUS_VALUES,
      default: PLATFORM_PAYMENT_STATUS.CAPTURED,
      index: true,
    },
    method: { type: String, default: "card" },
    idempotencyKey: { type: String, sparse: true, unique: true },
    capturedAt: { type: Date },
    errorCode: { type: String },
    errorDescription: { type: String },
    metadata: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true },
);

// Compound indexes for audit and financial reconciliation
PlatformPaymentSchema.index({ tenantId: 1, createdAt: -1 });
PlatformPaymentSchema.index({ razorpaySubscriptionId: 1, createdAt: -1 });

export default (mongoose.models.PlatformPayment as Model<IPlatformPayment>) ||
  mongoose.model<IPlatformPayment>("PlatformPayment", PlatformPaymentSchema);
