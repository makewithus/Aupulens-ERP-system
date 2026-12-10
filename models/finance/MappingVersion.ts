import mongoose, { Schema, Document, Model } from "mongoose";

/**
 * §62.5.1 `mapping_versions` (D17(3)): per tenant, entity and layout, the account → statement line
 * overrides on top of the registry mapping (version 0). Each version holds the full override set in
 * force from `effectiveFrom`; a change that moves a balance above the materiality threshold waits for
 * a second finance/admin user (CP-P5).
 */
export const MAPPING_VERSION_STATUS = ["pending", "approved", "rejected"] as const;
export type MappingVersionStatus = (typeof MAPPING_VERSION_STATUS)[number];

export interface IMappingVersion extends Document {
  tenantId: string;
  entityId: string;
  layoutId: string;
  version: number;
  status: MappingVersionStatus;
  effectiveFrom: string;
  overrides: Array<{ accountId: string; lineId: string }>;
  changes: Array<{ accountId: string; fromLineId: string | null; toLineId: string | null }>;
  statementEffect: Array<{ templateId: string; lineId: string; beforeMinor: number; afterMinor: number }>;
  movedMinor: number;
  materialityMinor: number;
  reason: string;
  changedBy: string;
  decidedBy?: string | null;
  decidedAt?: Date | null;
  createdAt: Date;
}

const MappingVersionSchema = new Schema<IMappingVersion>(
  {
    tenantId: { type: String, required: true },
    entityId: { type: String, required: true },
    layoutId: { type: String, required: true },
    version: { type: Number, required: true, min: 1 },
    status: { type: String, enum: MAPPING_VERSION_STATUS, required: true },
    effectiveFrom: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    overrides: { type: [{ _id: false, accountId: { type: String, required: true }, lineId: { type: String, required: true } }], default: [] },
    changes: { type: [{ _id: false, accountId: String, fromLineId: String, toLineId: String }], default: [] },
    statementEffect: { type: [{ _id: false, templateId: String, lineId: String, beforeMinor: Number, afterMinor: Number }], default: [] },
    movedMinor: { type: Number, required: true, min: 0 },
    materialityMinor: { type: Number, required: true, min: 0 },
    reason: { type: String, required: true, trim: true },
    changedBy: { type: String, required: true },
    decidedBy: { type: String, default: null },
    decidedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: "mapping_versions" },
);

MappingVersionSchema.index({ tenantId: 1, entityId: 1, layoutId: 1, version: 1 }, { unique: true });

const MappingVersion: Model<IMappingVersion> =
  (mongoose.models.MappingVersion as Model<IMappingVersion>) ||
  mongoose.model<IMappingVersion>("MappingVersion", MappingVersionSchema);

export default MappingVersion;
