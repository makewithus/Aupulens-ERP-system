import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * INV-02 (Cross-module 06 p. 3): Inventory valuation layers (`valuation_layers`), one per inbound internal move.
 */
export interface IValuationLayer extends Document {
  tenantId: string;
  itemId: mongoose.Types.ObjectId;
  warehouseId: mongoose.Types.ObjectId;
  locationId: mongoose.Types.ObjectId;
  moveId: mongoose.Types.ObjectId;
  qtyIn: number;
  qtyRemaining: number;
  unitCostMinor: number;
  valueRemainingMinor: number;
  landedCostAddedMinor: number;
  revaluations: Array<{ at: Date; deltaMinor: number; reason: string; moveId?: mongoose.Types.ObjectId }>;
  at: Date;
  createdAt: Date;
  updatedAt: Date;
}

const ValuationLayerSchema = new Schema<IValuationLayer>(
  {
    tenantId: { type: String, required: true },
    itemId: { type: Schema.Types.ObjectId, required: true },
    warehouseId: { type: Schema.Types.ObjectId, ref: "Warehouse", required: true },
    locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    moveId: { type: Schema.Types.ObjectId, ref: "StockLedgerMove", required: true },
    qtyIn: { type: Number, required: true, min: 0 },
    // Negative deficit layers are permitted when allowNegativeStock runs short so INV-GL stays exact.
    qtyRemaining: { type: Number, required: true },
    unitCostMinor: { type: Number, required: true, min: 0 },
    valueRemainingMinor: { type: Number, required: true },
    landedCostAddedMinor: { type: Number, default: 0, min: 0 },
    revaluations: [
      {
        at: { type: Date, required: true },
        deltaMinor: { type: Number, required: true },
        reason: { type: String, required: true },
        moveId: { type: Schema.Types.ObjectId },
      },
    ],
    at: { type: Date, required: true, default: Date.now },
  },
  { collection: "valuation_layers", timestamps: true },
);

ValuationLayerSchema.index({ tenantId: 1, itemId: 1, warehouseId: 1, qtyRemaining: 1, at: 1 });
ValuationLayerSchema.index({ tenantId: 1, moveId: 1 });

const ValuationLayer: Model<IValuationLayer> =
  (mongoose.models.ValuationLayer as Model<IValuationLayer>) ||
  mongoose.model<IValuationLayer>("ValuationLayer", ValuationLayerSchema);

export default ValuationLayer;

