import mongoose, { Schema, type Document, type Model } from "mongoose";

export interface IBomComponentLine {
  itemId: mongoose.Types.ObjectId;
  itemCode?: string;
  qtyPer: number;
  uom: string;
  scrapPct: number;
  operationSeq?: number;
}

export interface IBomByproductLine {
  itemId: mongoose.Types.ObjectId;
  itemCode?: string;
  qtyPer: number;
  uom: string;
  costCreditPct: number;
}

export interface IBom extends Document {
  tenantId: string;
  number: string;
  itemId: mongoose.Types.ObjectId;
  version: number;
  bomType: "manufacture" | "kit" | "subcontract";
  qtyBase: number;
  effectiveFrom?: Date;
  effectiveTo?: Date;
  active: boolean;
  lines: IBomComponentLine[];
  byproducts: IBomByproductLine[];
  routingId?: mongoose.Types.ObjectId;
  rolledUpUnitCostMinor: number;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const BomLineSchema = new Schema<IBomComponentLine>(
  {
    itemId: { type: Schema.Types.ObjectId, required: true },
    itemCode: { type: String, trim: true },
    qtyPer: { type: Number, required: true, min: 0.0001 },
    uom: { type: String, default: "PCS", trim: true },
    scrapPct: { type: Number, default: 0, min: 0, max: 99 },
    operationSeq: { type: Number },
  },
  { _id: false },
);

const BomByproductSchema = new Schema<IBomByproductLine>(
  {
    itemId: { type: Schema.Types.ObjectId, required: true },
    itemCode: { type: String, trim: true },
    qtyPer: { type: Number, required: true, min: 0.0001 },
    uom: { type: String, default: "PCS", trim: true },
    costCreditPct: { type: Number, default: 0, min: 0, max: 100 },
  },
  { _id: false },
);

const BomSchema = new Schema<IBom>(
  {
    tenantId: { type: String, required: true, index: true },
    number: { type: String, required: true, trim: true },
    itemId: { type: Schema.Types.ObjectId, required: true, index: true },
    version: { type: Number, required: true, default: 1, min: 1 },
    bomType: { type: String, enum: ["manufacture", "kit", "subcontract"], default: "manufacture" },
    qtyBase: { type: Number, required: true, default: 1, min: 0.0001 },
    effectiveFrom: { type: Date },
    effectiveTo: { type: Date },
    active: { type: Boolean, default: true },
    lines: { type: [BomLineSchema], default: [] },
    byproducts: { type: [BomByproductSchema], default: [] },
    routingId: { type: Schema.Types.ObjectId, ref: "Routing" },
    rolledUpUnitCostMinor: { type: Number, default: 0 },
    createdBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true, collection: "mfg_boms" },
);

BomSchema.index({ tenantId: 1, number: 1 }, { unique: true });
BomSchema.index({ tenantId: 1, itemId: 1, version: -1 });

const Bom: Model<IBom> =
  (mongoose.models.Bom as Model<IBom>) ||
  mongoose.model<IBom>("Bom", BomSchema);

export default Bom;

