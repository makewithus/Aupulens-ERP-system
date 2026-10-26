import mongoose, { Schema, Document, Model } from "mongoose";

export const PLATFORM_INVOICE_STATUS = {
  PAID: "paid",
  VOID: "void",
  REFUNDED: "refunded",
} as const;

export type PlatformInvoiceStatus =
  (typeof PLATFORM_INVOICE_STATUS)[keyof typeof PLATFORM_INVOICE_STATUS];

export interface IPlatformInvoiceCustomerDetails {
  name: string;
  email: string;
  address?: string;
  gstin?: string;
  state?: string;
}

export interface IPlatformInvoiceSellerDetails {
  name: string;
  address: string;
  pan?: string;
  gstin?: string;
  sacCode: string; // 998311 for IT Software as a Service
}

export interface IPlatformInvoiceTaxBreakdown {
  cgst?: number;
  sgst?: number;
  igst?: number;
  rate?: number; // e.g. 18 for 18%
}

export interface IPlatformInvoice extends Document {
  invoiceNumber: string;
  tenantId: string;
  subscriptionId?: mongoose.Types.ObjectId;
  paymentId?: mongoose.Types.ObjectId;
  razorpayPaymentId: string;
  razorpayInvoiceId?: string;
  planKey: string;
  planName: string;
  billingCycle: "monthly" | "yearly";
  amount: number;
  amountPaise: number;
  subtotal: number;
  taxAmount: number;
  taxBreakdown: IPlatformInvoiceTaxBreakdown;
  currency: string;
  status: PlatformInvoiceStatus;
  billingPeriodStart: Date;
  billingPeriodEnd: Date;
  paidAt: Date;
  customerDetails: IPlatformInvoiceCustomerDetails;
  sellerDetails: IPlatformInvoiceSellerDetails;
  metadata?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

const PlatformInvoiceSchema = new Schema<IPlatformInvoice>(
  {
    invoiceNumber: { type: String, required: true, unique: true, index: true },
    tenantId: { type: String, required: true, index: true },
    subscriptionId: { type: Schema.Types.ObjectId, ref: "PlatformSubscription", index: true },
    paymentId: { type: Schema.Types.ObjectId, ref: "PlatformPayment", index: true },
    razorpayPaymentId: { type: String, required: true, unique: true }, // one invoice per payment; backs createOrGetPlatformInvoice's E11000 race handling
    razorpayInvoiceId: { type: String, sparse: true, index: true },
    planKey: { type: String, required: true },
    planName: { type: String, required: true },
    billingCycle: { type: String, required: true, enum: ["monthly", "yearly"] },
    amount: { type: Number, required: true, min: 0 },
    amountPaise: { type: Number, required: true, min: 0 },
    subtotal: { type: Number, required: true, min: 0 },
    taxAmount: { type: Number, required: true, default: 0, min: 0 },
    taxBreakdown: {
      cgst: { type: Number, default: 0 },
      sgst: { type: Number, default: 0 },
      igst: { type: Number, default: 0 },
      rate: { type: Number, default: 0 },
    },
    currency: { type: String, required: true, default: "INR", uppercase: true },
    status: {
      type: String,
      required: true,
      enum: Object.values(PLATFORM_INVOICE_STATUS),
      default: PLATFORM_INVOICE_STATUS.PAID,
      index: true,
    },
    billingPeriodStart: { type: Date, required: true },
    billingPeriodEnd: { type: Date, required: true },
    paidAt: { type: Date, required: true },
    customerDetails: {
      name: { type: String, required: true },
      email: { type: String, required: true },
      address: { type: String },
      gstin: { type: String },
      state: { type: String },
    },
    sellerDetails: {
      name: { type: String, required: true },
      address: { type: String, required: true },
      pan: { type: String },
      gstin: { type: String },
      sacCode: { type: String, required: true, default: "998311" },
    },
    metadata: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true },
);

// Compound indexes for tenant queries and audit reports
PlatformInvoiceSchema.index({ tenantId: 1, createdAt: -1 });
PlatformInvoiceSchema.index({ status: 1, createdAt: -1 });

export default (mongoose.models.PlatformInvoice as Model<IPlatformInvoice>) ||
  mongoose.model<IPlatformInvoice>("PlatformInvoice", PlatformInvoiceSchema);
