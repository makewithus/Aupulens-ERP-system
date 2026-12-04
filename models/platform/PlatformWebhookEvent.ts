import mongoose, { Schema, Document, Model } from "mongoose";

export const WEBHOOK_EVENT_STATUS = {
  PENDING: "pending",
  PROCESSING: "processing",
  PROCESSED: "processed",
  FAILED: "failed",
} as const;

export const WEBHOOK_EVENT_STATUS_VALUES = Object.values(WEBHOOK_EVENT_STATUS);
export type WebhookEventStatus =
  (typeof WEBHOOK_EVENT_STATUS)[keyof typeof WEBHOOK_EVENT_STATUS];

/**
 * PlatformWebhookEvent: Durable ingestion log for platform SaaS webhooks.
 * Enforces atomic idempotency and replay protection.
 */
export interface IPlatformWebhookEvent extends Document {
  eventId: string;
  eventType: string;
  status: WebhookEventStatus;
  payload: Record<string, unknown>;
  tenantId?: string;
  processedAt?: Date;
  attempts: number;
  processingToken?: string;
  lastError?: string;
  createdAt: Date;
  updatedAt: Date;
}

const PlatformWebhookEventSchema = new Schema<IPlatformWebhookEvent>(
  {
    eventId: { type: String, required: true, unique: true },
    eventType: { type: String, required: true, index: true },
    status: {
      type: String,
      required: true,
      enum: WEBHOOK_EVENT_STATUS_VALUES,
      default: WEBHOOK_EVENT_STATUS.PENDING,
      index: true,
    },
    payload: { type: Schema.Types.Mixed, required: true },
    tenantId: { type: String, sparse: true, index: true },
    processedAt: { type: Date },
    attempts: { type: Number, default: 0 },
    processingToken: { type: String },
    lastError: { type: String },
  },
  { timestamps: true },
);

// Indexes for operational sweeps, DLQ monitoring, and debugging
PlatformWebhookEventSchema.index({ status: 1, createdAt: -1 });
PlatformWebhookEventSchema.index({ tenantId: 1, createdAt: -1 });

export default (mongoose.models.PlatformWebhookEvent as Model<IPlatformWebhookEvent>) ||
  mongoose.model<IPlatformWebhookEvent>("PlatformWebhookEvent", PlatformWebhookEventSchema);
