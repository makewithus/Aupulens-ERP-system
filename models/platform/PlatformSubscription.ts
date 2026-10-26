import mongoose, { Schema, Document, Model } from "mongoose";
import {
  BILLING_CYCLE_VALUES,
  PLAN_KEY_VALUES,
  BillingCycle,
  PlanKeyType,
} from "@/lib/constants/statuses";

export const PLATFORM_SUBSCRIPTION_STATUS = {
  ACTIVE: "active",
  TRIALING: "trialing",
  PAST_DUE: "past_due",
  CANCELED: "canceled",
  INCOMPLETE: "incomplete",
  PAUSED: "paused",
} as const;

export const PLATFORM_SUBSCRIPTION_STATUS_VALUES = Object.values(PLATFORM_SUBSCRIPTION_STATUS);
export type PlatformSubscriptionStatus =
  (typeof PLATFORM_SUBSCRIPTION_STATUS)[keyof typeof PLATFORM_SUBSCRIPTION_STATUS];

/**
 * PlatformSubscription: Authoritative SaaS subscription contract for a tenant.
 * Separated strictly from tenant business accounting data and sales invoices.
 */
export interface IPlatformSubscription extends Document {
  tenantId: string;
  planKey: PlanKeyType;
  billingCycle: BillingCycle;
  status: PlatformSubscriptionStatus;
  amount: number;
  currency: string;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  cancelAtPeriodEnd: boolean;
  canceledAt?: Date;
  endedAt?: Date;
  trialStart?: Date;
  trialEnd?: Date;
  gracePeriodEndsAt?: Date;
  razorpaySubscriptionId?: string;
  razorpayCustomerId?: string;
  razorpayPlanId?: string;
  metadata?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

const PlatformSubscriptionSchema = new Schema<IPlatformSubscription>(
  {
    tenantId: { type: String, required: true, index: true },
    planKey: { type: String, required: true, enum: PLAN_KEY_VALUES },
    billingCycle: { type: String, required: true, enum: BILLING_CYCLE_VALUES, default: "monthly" },
    status: {
      type: String,
      required: true,
      enum: PLATFORM_SUBSCRIPTION_STATUS_VALUES,
      default: PLATFORM_SUBSCRIPTION_STATUS.ACTIVE,
      index: true,
    },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, required: true, default: "INR", uppercase: true },
    currentPeriodStart: { type: Date, required: true },
    currentPeriodEnd: { type: Date, required: true, index: true },
    cancelAtPeriodEnd: { type: Boolean, default: false },
    canceledAt: { type: Date },
    endedAt: { type: Date },
    trialStart: { type: Date },
    trialEnd: { type: Date },
    gracePeriodEndsAt: { type: Date },
    razorpaySubscriptionId: { type: String, sparse: true, unique: true },
    razorpayCustomerId: { type: String, sparse: true, index: true },
    razorpayPlanId: { type: String, sparse: true },
    metadata: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true },
);

// Indexes for tenant queries and subscription lookups
PlatformSubscriptionSchema.index({ tenantId: 1, status: 1 });
PlatformSubscriptionSchema.index({ tenantId: 1, createdAt: -1 });

export default (mongoose.models.PlatformSubscription as Model<IPlatformSubscription>) ||
  mongoose.model<IPlatformSubscription>("PlatformSubscription", PlatformSubscriptionSchema);
