import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * INV-07 (Cross-module 06 p. 4): Landed cost allocation across validated receipt valuation layers (`landed_costs`).
 */
export const LANDED_COST_METHODS = ["value", "qty", "weight"] as const;
export type LandedCostMethod = (typeof LANDED_COST_METHODS)[number];

export interface ILandedCostAllocation {
  layerId: mongoose.Types.ObjectId;
  moveId: mongoose.Types.ObjectId;
  transferId?: mongoose.Types.ObjectId;
  itemId: mongoose.Types.ObjectId;
  itemCode?: string;
  warehouseId: mongoose.Types.ObjectId;
  locationId: mongoose.Types.ObjectId;
  qtyRemaining: number;
  weightBasis: number;
  allocatedMinor: number;
  previousValueMinor: number;
  newValueMinor: number;
  newUnitCostMinor: number;
}

export interface ILandedCost extends Document {
  tenantId: string;
  number: string;
  transferIds: mongoose.Types.ObjectId[];
  billId?: mongoose.Types.ObjectId;
  partnerId?: mongoose.Types.ObjectId;
  clearingAccountId: mongoose.Types.ObjectId;
  method: LandedCostMethod;
  totalMinor: number;
  date: Date;
  journalEntryId?: mongoose.Types.ObjectId;
  idempotencyKey?: string;
  createdBy?: mongoose.Types.ObjectId;
  allocations: ILandedCostAllocation[];
  createdAt: Date;
  updatedAt: Date;
}

const LandedCostAllocationSchema = new Schema<ILandedCostAllocation>(
  {
    layerId: { type: Schema.Types.ObjectId, ref: "ValuationLayer", required: true },
    moveId: { type: Schema.Types.ObjectId, ref: "StockLedgerMove", required: true },
    transferId: { type: Schema.Types.ObjectId, ref: "InventoryTransfer" },
    itemId: { type: Schema.Types.ObjectId, required: true },
    itemCode: { type: String, trim: true },
    warehouseId: { type: Schema.Types.ObjectId, ref: "Warehouse", required: true },
    locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    qtyRemaining: { type: Number, required: true, min: 0 },
    weightBasis: { type: Number, required: true, min: 0 },
    allocatedMinor: { type: Number, required: true, min: 0 },
    previousValueMinor: { type: Number, required: true, min: 0 },
    newValueMinor: { type: Number, required: true, min: 0 },
    newUnitCostMinor: { type: Number, required: true, min: 0 },
  },
  { _id: false },
);

const LandedCostSchema = new Schema<ILandedCost>(
  {
    tenantId: { type: String, required: true, index: true },
    number: { type: String, required: true, trim: true },
    transferIds: [{ type: Schema.Types.ObjectId, ref: "InventoryTransfer", required: true }],
    billId: { type: Schema.Types.ObjectId, ref: "Invoice" },
    partnerId: { type: Schema.Types.ObjectId },
    clearingAccountId: { type: Schema.Types.ObjectId, ref: "Account", required: true },
    method: { type: String, enum: LANDED_COST_METHODS, required: true },
    totalMinor: { type: Number, required: true, gt: 0 },
    date: { type: Date, required: true, default: Date.now },
    journalEntryId: { type: Schema.Types.ObjectId, ref: "JournalEntry" },
    idempotencyKey: { type: String, trim: true },
    createdBy: { type: Schema.Types.ObjectId },
    allocations: { type: [LandedCostAllocationSchema], default: [] },
  },
  { collection: "landed_costs", timestamps: true },
);

LandedCostSchema.index({ tenantId: 1, number: 1 }, { unique: true });
LandedCostSchema.index({ tenantId: 1, date: -1 });
LandedCostSchema.index(
  { tenantId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } } },
);

const LandedCost: Model<ILandedCost> =
  (mongoose.models.LandedCost as Model<ILandedCost>) ||
  mongoose.model<ILandedCost>("LandedCost", LandedCostSchema);

export default LandedCost;

