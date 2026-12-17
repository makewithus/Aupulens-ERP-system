import mongoose, { Schema, type Document, type Model } from "mongoose";

export interface IRoutingOperation {
  seq: number;
  name: string;
  workCentreId: mongoose.Types.ObjectId;
  setupMinutes: number;
  runMinutesPerUnit: number;
  isSubcontract: boolean;
  vendorPartyId?: mongoose.Types.ObjectId;
  subcontractRateMinor?: number;
}

export interface IRouting extends Document {
  tenantId: string;
  code: string;
  name: string;
  version: number;
  operations: IRoutingOperation[];
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const RoutingOpSchema = new Schema<IRoutingOperation>(
  {
    seq: { type: Number, required: true },
    name: { type: String, required: true, trim: true },
    workCentreId: { type: Schema.Types.ObjectId, ref: "WorkCentre", required: true },
    setupMinutes: { type: Number, default: 0, min: 0 },
    runMinutesPerUnit: { type: Number, default: 0, min: 0 },
    isSubcontract: { type: Boolean, default: false },
    vendorPartyId: { type: Schema.Types.ObjectId, ref: "Party" },
    subcontractRateMinor: { type: Number, default: 0, min: 0 },
  },
  { _id: false },
);

const RoutingSchema = new Schema<IRouting>(
  {
    tenantId: { type: String, required: true, index: true },
    code: { type: String, required: true, trim: true, uppercase: true },
    name: { type: String, required: true, trim: true },
    version: { type: Number, default: 1, min: 1 },
    operations: { type: [RoutingOpSchema], default: [] },
    active: { type: Boolean, default: true },
  },
  { timestamps: true, collection: "mfg_routings" },
);

RoutingSchema.index({ tenantId: 1, code: 1, version: 1 }, { unique: true });

const Routing: Model<IRouting> =
  (mongoose.models.Routing as Model<IRouting>) ||
  mongoose.model<IRouting>("Routing", RoutingSchema);

export default Routing;

