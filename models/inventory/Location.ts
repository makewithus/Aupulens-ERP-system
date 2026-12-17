import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * INV-01 (Cross-module 06 pp. 2, 6): Canonical warehouse & virtual location master (`locations`).
 */
export const LOCATION_KINDS = [
  "internal",
  "supplier",
  "customer",
  "production",
  "scrap",
  "transit",
  "inspection",
  "adjustment",
  "job_worker",
  "consignment",
] as const;

export type LocationKind = (typeof LOCATION_KINDS)[number];

export interface ILocation extends Document {
  tenantId: string;
  warehouseId: mongoose.Types.ObjectId;
  code: string;
  name: string;
  kind: LocationKind;
  parentId?: mongoose.Types.ObjectId;
  sequence: number;
  capacity?: { units?: number; pallets?: number };
  branchId?: string;
  gstin?: string;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const LocationSchema = new Schema<ILocation>(
  {
    tenantId: { type: String, required: true, index: true },
    warehouseId: { type: Schema.Types.ObjectId, ref: "Warehouse", required: true },
    code: { type: String, required: true, trim: true, uppercase: true },
    name: { type: String, required: true, trim: true },
    kind: { type: String, enum: LOCATION_KINDS, required: true },
    parentId: { type: Schema.Types.ObjectId, ref: "Location" },
    sequence: { type: Number, default: 10 },
    capacity: {
      units: { type: Number, min: 0 },
      pallets: { type: Number, min: 0 },
    },
    branchId: { type: String, trim: true },
    gstin: { type: String, trim: true, uppercase: true },
    active: { type: Boolean, default: true },
  },
  { collection: "locations", timestamps: true },
);

LocationSchema.index({ tenantId: 1, warehouseId: 1, code: 1 }, { unique: true });
LocationSchema.index({ tenantId: 1, kind: 1, warehouseId: 1 });

const Location: Model<ILocation> =
  (mongoose.models.Location as Model<ILocation>) ||
  mongoose.model<ILocation>("Location", LocationSchema);

export default Location;

