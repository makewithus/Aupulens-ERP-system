import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * PLT-02 (CM03 p. 33): 24-hour cached GSTIN taxpayer lookup results (`gstin_cache`).
 */
export interface IGstinCache extends Document {
  tenantId: string;
  gstin: string;
  stateCode: string;
  pan: string;
  entityType: string;
  isCompany: boolean;
  legalName: string;
  tradeName?: string;
  status: "active" | "cancelled" | "suspended";
  address: {
    street?: string;
    city?: string;
    state?: string;
    zip?: string;
  };
  sourceProvider: string;
  fetchedAt: Date;
  expiresAt: Date;
}

const GstinCacheSchema = new Schema<IGstinCache>(
  {
    tenantId: { type: String, required: true },
    gstin: { type: String, required: true, trim: true, uppercase: true },
    stateCode: { type: String, required: true },
    pan: { type: String, required: true },
    entityType: { type: String, required: true },
    isCompany: { type: Boolean, default: false },
    legalName: { type: String, required: true },
    tradeName: { type: String },
    status: { type: String, enum: ["active", "cancelled", "suspended"], default: "active" },
    address: {
      street: { type: String },
      city: { type: String },
      state: { type: String },
      zip: { type: String },
    },
    sourceProvider: { type: String, required: true },
    fetchedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
  },
  { collection: "gstin_cache", timestamps: false },
);

GstinCacheSchema.index({ tenantId: 1, gstin: 1 }, { unique: true });
GstinCacheSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const GstinCache: Model<IGstinCache> =
  (mongoose.models.GstinCache as Model<IGstinCache>) ||
  mongoose.model<IGstinCache>("GstinCache", GstinCacheSchema);

export default GstinCache;

