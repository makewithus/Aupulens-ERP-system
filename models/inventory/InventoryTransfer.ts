import mongoose, { Schema, type Document, type Model } from "mongoose";
import { DOCUMENT_ENGINES, type DocumentEngine } from "@/lib/platform/documentEngine";

/**
 * INV-01 (Cross-module 06 pp. 2-3): Kernel-governed inventory transfer document (`inventory_transfers`).
 * Stock quantities and values are derived purely from append-only `stock_moves` created when `validate` completes.
 */
export const INVENTORY_TRANSFER_OPERATIONS = [
  "receipt",
  "delivery",
  "internal",
  "return_in",
  "return_out",
  "mfg_issue",
  "mfg_output",
  "adjustment",
] as const;

export type InventoryTransferOperation = (typeof INVENTORY_TRANSFER_OPERATIONS)[number];

export const INVENTORY_TRANSFER_STATES = ["draft", "ready", "qc", "done", "cancelled"] as const;
export type InventoryTransferState = (typeof INVENTORY_TRANSFER_STATES)[number];

export interface IInventoryTransferLine {
  _id?: mongoose.Types.ObjectId;
  itemId: mongoose.Types.ObjectId;
  itemCode?: string;
  itemName?: string;
  uom: string;
  qtyDemand: number;
  qtyDone: number;
  fromLocationId: mongoose.Types.ObjectId;
  toLocationId: mongoose.Types.ObjectId;
  lotId?: mongoose.Types.ObjectId;
  lotIds?: mongoose.Types.ObjectId[];
  serials?: string[];
  /** Unit cost in integer paise per transfer unit (on receipt; valuation fills on outbound). */
  unitCostMinor?: number;
  valueMinor?: number;
  sourceLineId?: mongoose.Types.ObjectId;
  dims?: Record<string, string>;
  reasonCode?: string;
  offsetAccountId?: mongoose.Types.ObjectId;
  overReceiptApproved?: boolean;
}

export interface IInventoryTransfer extends Document {
  tenantId: string;
  number: string;
  operation: InventoryTransferOperation;
  partyId?: mongoose.Types.ObjectId;
  warehouseId: mongoose.Types.ObjectId;
  source?: {
    type?: "purchase.order" | "sales.order" | "mfg.production_order" | "sales.return" | "purchase.return" | "migration" | "delivery_challan";
    id?: mongoose.Types.ObjectId;
    number?: string;
  };
  lines: IInventoryTransferLine[];
  state: InventoryTransferState;
  scheduledAt: Date;
  doneAt?: Date;
  journalEntryId?: mongoose.Types.ObjectId;
  stockMoveIds?: mongoose.Types.ObjectId[];
  reversedTransferId?: mongoose.Types.ObjectId;
  legacyTransferId?: mongoose.Types.ObjectId;
  /** I-31: these documents exist only on the kernel. */
  engine?: DocumentEngine;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const TransferLineSchema = new Schema<IInventoryTransferLine>(
  {
    itemId: { type: Schema.Types.ObjectId, required: true },
    itemCode: { type: String, trim: true },
    itemName: { type: String, trim: true },
    uom: { type: String, default: "PCS", trim: true },
    qtyDemand: { type: Number, required: true, min: 0 },
    qtyDone: { type: Number, default: 0, min: 0 },
    fromLocationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    toLocationId: { type: Schema.Types.ObjectId, ref: "Location", required: true },
    lotId: { type: Schema.Types.ObjectId },
    lotIds: [{ type: Schema.Types.ObjectId }],
    serials: [{ type: String, trim: true }],
    unitCostMinor: { type: Number },
    valueMinor: { type: Number },
    sourceLineId: { type: Schema.Types.ObjectId },
    dims: { type: Schema.Types.Mixed },
    reasonCode: { type: String, trim: true },
    offsetAccountId: { type: Schema.Types.ObjectId },
    overReceiptApproved: { type: Boolean, default: false },
  },
  { _id: true },
);

const InventoryTransferSchema = new Schema<IInventoryTransfer>(
  {
    tenantId: { type: String, required: true, index: true },
    number: { type: String, required: true, trim: true },
    operation: { type: String, enum: INVENTORY_TRANSFER_OPERATIONS, required: true },
    partyId: { type: Schema.Types.ObjectId },
    warehouseId: { type: Schema.Types.ObjectId, ref: "Warehouse", required: true },
    source: {
      type: {
        type: String,
        enum: ["purchase.order", "sales.order", "mfg.production_order", "sales.return", "purchase.return", "migration", "delivery_challan"],
      },
      id: { type: Schema.Types.ObjectId },
      number: { type: String, trim: true },
    },
    lines: { type: [TransferLineSchema], default: [] },
    state: { type: String, enum: INVENTORY_TRANSFER_STATES, default: "draft", required: true },
    scheduledAt: { type: Date, default: Date.now },
    doneAt: { type: Date },
    journalEntryId: { type: Schema.Types.ObjectId, ref: "JournalEntry" },
    stockMoveIds: [{ type: Schema.Types.ObjectId, ref: "StockLedgerMove" }],
    reversedTransferId: { type: Schema.Types.ObjectId, ref: "InventoryTransfer" },
    legacyTransferId: { type: Schema.Types.ObjectId, ref: "StockTransfer" },
    engine: { type: String, enum: DOCUMENT_ENGINES, default: "kernel", immutable: true },
    createdBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { collection: "inventory_transfers", timestamps: true },
);

InventoryTransferSchema.index({ tenantId: 1, number: 1 }, { unique: true });
InventoryTransferSchema.index({ tenantId: 1, state: 1, scheduledAt: -1 });
InventoryTransferSchema.index({ tenantId: 1, operation: 1, createdAt: -1 });

const InventoryTransfer: Model<IInventoryTransfer> =
  (mongoose.models.InventoryTransfer as Model<IInventoryTransfer>) ||
  mongoose.model<IInventoryTransfer>("InventoryTransfer", InventoryTransferSchema);

export default InventoryTransfer;

