import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * PLT-02 (CM03 p. 5): Per-tenant GSP adapter configuration (`gsp_config`).
 */
export interface IGspConfig extends Document {
  tenantId: string;
  provider: string;
  mode: "sandbox" | "live";
  gstin?: string;
  username?: string;
  encryptedSecret?: string;
  endpointUrl?: string;
  enabled: boolean;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const GspConfigSchema = new Schema<IGspConfig>(
  {
    tenantId: { type: String, required: true },
    provider: { type: String, required: true, default: "sandbox", trim: true },
    mode: { type: String, enum: ["sandbox", "live"], default: "sandbox" },
    gstin: { type: String, trim: true, uppercase: true },
    username: { type: String, trim: true },
    encryptedSecret: { type: String },
    endpointUrl: { type: String, trim: true },
    enabled: { type: Boolean, default: true },
    createdBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { collection: "gsp_config", timestamps: true },
);

GspConfigSchema.index({ tenantId: 1 }, { unique: true });

const GspConfig: Model<IGspConfig> =
  (mongoose.models.GspConfig as Model<IGspConfig>) ||
  mongoose.model<IGspConfig>("GspConfig", GspConfigSchema);

export default GspConfig;

