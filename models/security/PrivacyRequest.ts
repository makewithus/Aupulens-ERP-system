import mongoose, { Schema, type Model } from "mongoose";

/**
 * §69.5 / CMP-17: DPDP / Privacy rights workflow (`privacy_requests`).
 * Records access, correction, erasure, and full data-export requests with legal-hold awareness.
 */
export interface IPrivacyRequest {
  _id: mongoose.Types.ObjectId;
  tenantId: string;
  requestType: "access" | "correction" | "erasure" | "data_export";
  subjectEmail: string;
  subjectPartyId?: mongoose.Types.ObjectId;
  status: "open" | "in_review" | "completed" | "rejected";
  legalHold: boolean;
  notes?: string;
  resolutionNotes?: string;
  requestedBy: string;
  resolvedBy?: string;
  resolvedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const PrivacyRequestSchema = new Schema<IPrivacyRequest>(
  {
    tenantId: { type: String, required: true, index: true },
    requestType: {
      type: String,
      enum: ["access", "correction", "erasure", "data_export"],
      required: true,
    },
    subjectEmail: { type: String, required: true, trim: true, lowercase: true },
    subjectPartyId: { type: Schema.Types.ObjectId, ref: "Party" },
    status: {
      type: String,
      enum: ["open", "in_review", "completed", "rejected"],
      default: "open",
      required: true,
    },
    legalHold: { type: Boolean, default: false },
    notes: { type: String, trim: true, maxlength: 1000 },
    resolutionNotes: { type: String, trim: true, maxlength: 1000 },
    requestedBy: { type: String, required: true },
    resolvedBy: { type: String },
    resolvedAt: { type: Date },
  },
  { collection: "privacy_requests", timestamps: true },
);

PrivacyRequestSchema.index({ tenantId: 1, status: 1, createdAt: -1 });
PrivacyRequestSchema.index({ tenantId: 1, subjectEmail: 1 });

const PrivacyRequest: Model<IPrivacyRequest> =
  (mongoose.models.PrivacyRequest as Model<IPrivacyRequest>) ||
  mongoose.model<IPrivacyRequest>("PrivacyRequest", PrivacyRequestSchema);

export default PrivacyRequest;

