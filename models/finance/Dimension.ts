import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * PLT-04 (CM03 p. 7, FTG p. 33): Canonical accounting dimensions (`dimensions` collection).
 */
export const DIMENSION_KINDS = ["branch", "department", "costCentre", "project", "warehouse"] as const;
export type DimensionKind = (typeof DIMENSION_KINDS)[number];

export interface IDimension extends Document {
  tenantId: string;
  kind: DimensionKind;
  code: string;
  name: string;
  orgUnitId?: mongoose.Types.ObjectId;
  parentId?: mongoose.Types.ObjectId;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const DimensionSchema = new Schema<IDimension>(
  {
    tenantId: { type: String, required: true, index: true },
    kind: { type: String, enum: DIMENSION_KINDS, required: true },
    code: { type: String, required: true, trim: true, uppercase: true },
    name: { type: String, required: true, trim: true },
    orgUnitId: { type: Schema.Types.ObjectId, ref: "OrgUnit" },
    parentId: { type: Schema.Types.ObjectId, ref: "Dimension" },
    active: { type: Boolean, default: true },
  },
  { collection: "dimensions", timestamps: true },
);

DimensionSchema.index({ tenantId: 1, kind: 1, code: 1 }, { unique: true });
DimensionSchema.index({ tenantId: 1, orgUnitId: 1 });

const Dimension: Model<IDimension> =
  (mongoose.models.Dimension as Model<IDimension>) ||
  mongoose.model<IDimension>("Dimension", DimensionSchema);

export default Dimension;

