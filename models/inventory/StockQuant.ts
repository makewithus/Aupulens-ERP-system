import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * INV-02 (Cross-module 06 p. 3): Rebuildable inventory projection per item, location & lot (`stock_quants`).
 */
export interface IStockQuant extends Document {
  tenantId: string;
  itemId: mongoose.Types.ObjectId;
  warehouseId: mongoose.Types.ObjectId;
  locationId: mongoose.Types.ObjectId;
  lotId?: mongoose.Types.ObjectId;
  lotKey: string;
  onHand: number;
  reserved: number;
  valueMinor: number;
  avgCostMinor: number;
  abcClass?: "A" | "B" | "C";
  updatedAt: Date;
}

const StockQuantSchema = new Schema<IStockQuant>(
  {
    tenantId: { type: String, required: true },
    itemId: { type: Schema.Types.ObjectId, required: true },
    warehouseId: { type: Schema.Types.ObjectId, ref: "Warehouse", required: true },
    locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    lotId: { type: Schema.Types.ObjectId },
    lotKey: { type: String, default: "default", required: true },
    onHand: { type: Number, required: true, default: 0 },
    reserved: { type: Number, required: true, default: 0, min: 0 },
    valueMinor: { type: Number, required: true, default: 0 },
    avgCostMinor: { type: Number, required: true, default: 0, min: 0 },
    abcClass: { type: String, enum: ["A", "B", "C"] },
  },
  { collection: "stock_quants", timestamps: { createdAt: false, updatedAt: true } },
);

StockQuantSchema.index({ tenantId: 1, itemId: 1, locationId: 1, lotKey: 1 }, { unique: true });
StockQuantSchema.index({ tenantId: 1, warehouseId: 1, itemId: 1 });

const StockQuant: Model<IStockQuant> =
  (mongoose.models.StockQuant as Model<IStockQuant>) ||
  mongoose.model<IStockQuant>("StockQuant", StockQuantSchema);

export default StockQuant;

