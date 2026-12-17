import mongoose, { Schema, Document, Model } from "mongoose";

export const STATUTORY_SCHEME_CODES = [
  "PF",
  "EPS",
  "EDLI",
  "PF_ADMIN",
  "ESI",
  "PT",
  "LWF",
  "TDS_392",
  "GRATUITY",
] as const;

export type StatutorySchemeCode = (typeof STATUTORY_SCHEME_CODES)[number];

export interface IStatutoryScheme extends Document {
  tenantId: string;
  code: StatutorySchemeCode;
  stateCode?: string;
  effectiveFrom: Date;
  effectiveTo?: Date | null;
  params: Record<string, unknown>;
  source: string;
  verificationStatus?: "REVIEW_REQUIRED" | "VERIFIED";
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const StatutorySchemeSchema = new Schema<IStatutoryScheme>(
  {
    tenantId: { type: String, required: true, index: true },
    code: {
      type: String,
      enum: STATUTORY_SCHEME_CODES,
      required: true,
    },
    stateCode: { type: String, trim: true, uppercase: true },
    effectiveFrom: { type: Date, required: true },
    effectiveTo: { type: Date, default: null },
    params: { type: Schema.Types.Mixed, required: true },
    source: { type: String, required: true, trim: true },
    verificationStatus: {
      type: String,
      enum: ["REVIEW_REQUIRED", "VERIFIED"],
      default: "REVIEW_REQUIRED",
    },
    createdBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true, collection: "statutory_schemes" },
);

StatutorySchemeSchema.index(
  { tenantId: 1, code: 1, stateCode: 1, effectiveFrom: -1 },
  { unique: true },
);

const StatutoryScheme: Model<IStatutoryScheme> =
  (mongoose.models.StatutoryScheme as Model<IStatutoryScheme>) ||
  mongoose.model<IStatutoryScheme>("StatutoryScheme", StatutorySchemeSchema);

export default StatutoryScheme;

