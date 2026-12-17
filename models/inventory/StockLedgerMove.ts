import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * INV-02 (Cross-module 06 p. 3): Append-only stock ledger (`stock_moves`).
 * Written solely by kernel `inventory.transfer` effects; mutations and deletes are blocked.
 */
export interface IStockLedgerMove extends Document {
  tenantId: string;
  transferId: mongoose.Types.ObjectId;
  lineId: mongoose.Types.ObjectId;
  itemId: mongoose.Types.ObjectId;
  warehouseId: mongoose.Types.ObjectId;
  lotId?: mongoose.Types.ObjectId;
  serial?: string;
  fromLocationId: mongoose.Types.ObjectId;
  toLocationId: mongoose.Types.ObjectId;
  /** Positive quantity in item base UoM; movement direction comes from locations. */
  qty: number;
  unitCostMinor: number;
  valueMinor: number;
  at: Date;
  periodId?: mongoose.Types.ObjectId;
  eventId?: mongoose.Types.ObjectId;
  journalEntryId?: mongoose.Types.ObjectId;
  reversalOf?: mongoose.Types.ObjectId;
  dims?: Record<string, string>;
  legacy?: boolean;
  createdAt: Date;
}

const StockLedgerMoveSchema = new Schema<IStockLedgerMove>(
  {
    tenantId: { type: String, required: true },
    transferId: { type: Schema.Types.ObjectId, ref: "InventoryTransfer", required: true },
    lineId: { type: Schema.Types.ObjectId, required: true },
    itemId: { type: Schema.Types.ObjectId, required: true },
    warehouseId: { type: Schema.Types.ObjectId, ref: "Warehouse", required: true },
    lotId: { type: Schema.Types.ObjectId },
    serial: { type: String, trim: true },
    fromLocationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    toLocationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    qty: { type: Number, required: true, gt: 0 },
    unitCostMinor: { type: Number, required: true, min: 0 },
    valueMinor: { type: Number, required: true, min: 0 },
    at: { type: Date, required: true, default: Date.now },
    periodId: { type: Schema.Types.ObjectId },
    eventId: { type: Schema.Types.ObjectId },
    journalEntryId: { type: Schema.Types.ObjectId, ref: "JournalEntry" },
    reversalOf: { type: Schema.Types.ObjectId, ref: "StockLedgerMove" },
    dims: { type: Schema.Types.Mixed },
    legacy: { type: Boolean, default: false },
  },
  { collection: "stock_moves", timestamps: { createdAt: true, updatedAt: false } },
);

StockLedgerMoveSchema.index({ tenantId: 1, itemId: 1, at: 1 });
StockLedgerMoveSchema.index({ tenantId: 1, transferId: 1 });
StockLedgerMoveSchema.index({ tenantId: 1, warehouseId: 1, at: -1 });

for (const op of ["findOneAndUpdate", "updateOne", "updateMany", "deleteOne", "deleteMany", "findOneAndDelete"] as const) {
  StockLedgerMoveSchema.pre(op, function () {
    throw new Error("stock_moves rows are append-only and cannot be mutated or deleted.");
  });
}

const StockLedgerMove: Model<IStockLedgerMove> =
  (mongoose.models.StockLedgerMove as Model<IStockLedgerMove>) ||
  mongoose.model<IStockLedgerMove>("StockLedgerMove", StockLedgerMoveSchema);

export default StockLedgerMove;

