import mongoose, { Schema, Document, Model } from "mongoose";

export interface IStock extends Document {
  product: mongoose.Types.ObjectId;
  quantity: number;
  type: "in" | "out" | "adjustment";
  reference: string;
  notes?: string;
  warehouse?: string; // Optional for now
  isReserved?: boolean;
  tenantId?: string;
  createdBy?: mongoose.Types.ObjectId;
  migrationSourceKey?: string;
  migrationBatchId?: string;
}

const StockSchema: Schema<IStock> = new Schema(
  {
    product: { type: Schema.Types.ObjectId, ref: "Product", required: true },
    quantity: { type: Number, required: true },
    type: {
      type: String,
      enum: ["in", "out", "adjustment"],
      required: true,
    },
    reference: { type: String, required: true }, // e.g., "INV-001", "Manual Integration"
    notes: { type: String },
    warehouse: { type: String },
    isReserved: { type: Boolean, default: false }, // For virtual stock reservations
    tenantId: { type: String, index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: "User" },
    migrationSourceKey: { type: String },
    migrationBatchId: { type: String },
  },
  { timestamps: true },
);

StockSchema.index({ product: 1, tenantId: 1 });
// On-hand-quantity lookups (stockGuard, /api/inventory/stock, stock/levels, the
// transfer availability check, summaryMetrics) filter {tenantId, product,
// isReserved} and read each row through lib/inventory/stockQuantity.ts:
// `type` decides the direction of in/out rows (writers disagree on the sign of
// `out`), adjustments keep their sign, reservations are not stock (C-07).
StockSchema.index({ tenantId: 1, product: 1, type: 1, isReserved: 1 });
StockSchema.index(
  { tenantId: 1, migrationSourceKey: 1 },
  { unique: true, partialFilterExpression: { migrationSourceKey: { $exists: true } } },
);

const Stock: Model<IStock> =
  (mongoose.models.Stock as Model<IStock>) ||
  mongoose.model<IStock>("Stock", StockSchema);

export default Stock;
