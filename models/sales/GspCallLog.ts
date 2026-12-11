import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * PLT-02 (CM03 p. 5): Idempotent request/response log for GSP calls (`gsp_logs`).
 */
export type GspOperation =
  | "lookupGstin"
  | "generateIrn"
  | "cancelIrn"
  | "generateEwayBill"
  | "cancelEwayBill";

export interface IGspCallLog extends Document {
  tenantId: string;
  operation: GspOperation;
  idempotencyKey: string;
  provider: string;
  status: "success" | "failed";
  requestSummary: Record<string, unknown>;
  responseBody: Record<string, unknown>;
  error?: string;
  durationMs: number;
  createdAt: Date;
}

const GspCallLogSchema = new Schema<IGspCallLog>(
  {
    tenantId: { type: String, required: true },
    operation: {
      type: String,
      enum: ["lookupGstin", "generateIrn", "cancelIrn", "generateEwayBill", "cancelEwayBill"],
      required: true,
    },
    idempotencyKey: { type: String, required: true },
    provider: { type: String, required: true },
    status: { type: String, enum: ["success", "failed"], required: true },
    requestSummary: { type: Schema.Types.Mixed, default: {} },
    responseBody: { type: Schema.Types.Mixed, default: {} },
    error: { type: String },
    durationMs: { type: Number, default: 0 },
  },
  { collection: "gsp_logs", timestamps: { createdAt: true, updatedAt: false } },
);

GspCallLogSchema.index({ tenantId: 1, operation: 1, idempotencyKey: 1 }, { unique: true });

const GspCallLog: Model<IGspCallLog> =
  (mongoose.models.GspCallLog as Model<IGspCallLog>) ||
  mongoose.model<IGspCallLog>("GspCallLog", GspCallLogSchema);

export default GspCallLog;

