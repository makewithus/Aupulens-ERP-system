import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * INV-02 (Cross-module 06 p. 3): Explicit inventory reservations tied to transfers/orders (`reservations`).
 */
export interface IStockReservation extends Document {
  tenantId: string;
  transferId?: mongoose.Types.ObjectId;
  itemId: mongoose.Types.ObjectId;
  warehouseId: mongoose.Types.ObjectId;
  locationId: mongoose.Types.ObjectId;
  lotId?: mongoose.Types.ObjectId;
  qty: number;
  forDoc: {
    type: string;
    id: mongoose.Types.ObjectId;
    lineId?: mongoose.Types.ObjectId;
  };
  state: "active" | "consumed" | "released";
  expiresAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const StockReservationSchema = new Schema<IStockReservation>(
  {
    tenantId: { type: String, required: true },
    transferId: { type: Schema.Types.ObjectId, ref: "InventoryTransfer" },
    itemId: { type: Schema.Types.ObjectId, required: true },
    warehouseId: { type: Schema.Types.ObjectId, ref: "Warehouse", required: true },
    locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    lotId: { type: Schema.Types.ObjectId },
    qty: { type: Number, required: true, gt: 0 },
    forDoc: {
      type: { type: String, required: true },
      id: { type: Schema.Types.ObjectId, required: true },
      lineId: { type: Schema.Types.ObjectId },
    },
    state: { type: String, enum: ["active", "consumed", "released"], default: "active", required: true },
    expiresAt: { type: Date },
  },
  { collection: "reservations", timestamps: true },
);

StockReservationSchema.index({ tenantId: 1, itemId: 1, locationId: 1, state: 1 });
StockReservationSchema.index({ tenantId: 1, transferId: 1, state: 1 });

const StockReservation: Model<IStockReservation> =
  (mongoose.models.StockReservation as Model<IStockReservation>) ||
  mongoose.model<IStockReservation>("StockReservation", StockReservationSchema);

export default StockReservation;

