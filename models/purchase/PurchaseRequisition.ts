import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * PRC-01 (Cross-module 05 pp. 2, 7): Kernel purchase requisition (`purchase_requisitions`).
 */
export const REQUISITION_STATES = ["draft", "submitted", "approved", "rejected", "ordered", "cancelled"] as const;
export type RequisitionState = (typeof REQUISITION_STATES)[number];

export const REQUISITION_SOURCES = ["user", "mrp", "reorder", "project"] as const;
export type RequisitionSource = (typeof REQUISITION_SOURCES)[number];

export interface IRequisitionLine {
  _id?: mongoose.Types.ObjectId;
  itemId?: mongoose.Types.ObjectId;
  description: string;
  qty: number;
  uom: string;
  neededBy: Date;
  estUnitPriceMinor?: number;
  dims?: Record<string, string>;
  budgetLineId?: mongoose.Types.ObjectId;
}

export interface IPurchaseRequisition extends Document {
  tenantId: string;
  number: string;
  requestedBy: { kind: "user" | "agent" | "system"; id: string; name?: string };
  orgUnitId?: mongoose.Types.ObjectId;
  lines: IRequisitionLine[];
  source: RequisitionSource;
  state: RequisitionState;
  rejectionReason?: string;
  orderedPoIds?: mongoose.Types.ObjectId[];
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const RequisitionLineSchema = new Schema<IRequisitionLine>(
  {
    itemId: { type: Schema.Types.ObjectId },
    description: { type: String, required: true, trim: true },
    qty: { type: Number, required: true, gt: 0 },
    uom: { type: String, default: "PCS", trim: true },
    neededBy: { type: Date, required: true, default: Date.now },
    estUnitPriceMinor: { type: Number, min: 0 },
    dims: { type: Schema.Types.Mixed },
    budgetLineId: { type: Schema.Types.ObjectId },
  },
  { _id: true },
);

const PurchaseRequisitionSchema = new Schema<IPurchaseRequisition>(
  {
    tenantId: { type: String, required: true, index: true },
    number: { type: String, required: true, trim: true },
    requestedBy: {
      kind: { type: String, enum: ["user", "agent", "system"], default: "user" },
      id: { type: String, required: true },
      name: { type: String, trim: true },
    },
    orgUnitId: { type: Schema.Types.ObjectId },
    lines: { type: [RequisitionLineSchema], default: [] },
    source: { type: String, enum: REQUISITION_SOURCES, default: "user" },
    state: { type: String, enum: REQUISITION_STATES, default: "draft", required: true },
    rejectionReason: { type: String, trim: true },
    orderedPoIds: [{ type: Schema.Types.ObjectId, ref: "PurchaseOrder" }],
    createdBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { collection: "purchase_requisitions", timestamps: true },
);

PurchaseRequisitionSchema.index({ tenantId: 1, number: 1 }, { unique: true });
PurchaseRequisitionSchema.index({ tenantId: 1, state: 1, createdAt: -1 });

const PurchaseRequisition: Model<IPurchaseRequisition> =
  (mongoose.models.PurchaseRequisition as Model<IPurchaseRequisition>) ||
  mongoose.model<IPurchaseRequisition>("PurchaseRequisition", PurchaseRequisitionSchema);

export default PurchaseRequisition;

