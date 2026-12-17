import mongoose, { Schema, type Document, type Model } from "mongoose";

export const CUSTOMS_ENTRY_STATES = ["draft", "assessed", "paid", "cleared", "rejected"] as const;
export type CustomsEntryState = (typeof CUSTOMS_ENTRY_STATES)[number];

export interface ICustomsItem {
  description: string;
  hsCode: string;
  qty: number;
  assessableValueMinor: number;
  bcdRate: number;
  swsRate: number;
  igstRate: number;
  bcdMinor: number;
  swsMinor: number;
  igstMinor: number;
}

export interface ICustomsEntry extends Document {
  tenantId: string;
  entryNumber: string;
  declarationType: "import" | "export" | "transit";
  shipmentId?: mongoose.Types.ObjectId;
  transferId?: mongoose.Types.ObjectId;
  customsAuthorityPartyId?: mongoose.Types.ObjectId;
  customsOffice: string;
  portCode?: string;
  country: string;
  currency: string;
  assessableValueMinor: number;
  bcdMinor: number;
  swsMinor: number;
  igstMinor: number;
  totalLandedDutyMinor: number;
  totalPayableMinor: number;
  items: ICustomsItem[];
  state: CustomsEntryState;
  assessedAt?: Date;
  paidAt?: Date;
  clearedAt?: Date;
  assessedJournalId?: mongoose.Types.ObjectId;
  paidJournalId?: mongoose.Types.ObjectId;
  legacyClearanceId?: mongoose.Types.ObjectId;
  dims?: Record<string, string>;
  createdAt: Date;
  updatedAt: Date;
}

const CustomsItemSchema = new Schema<ICustomsItem>(
  {
    description: { type: String, required: true },
    hsCode: { type: String, required: true },
    qty: { type: Number, required: true, min: 0 },
    assessableValueMinor: { type: Number, required: true, min: 0 },
    bcdRate: { type: Number, default: 0, min: 0 },
    swsRate: { type: Number, default: 10, min: 0 },
    igstRate: { type: Number, default: 18, min: 0 },
    bcdMinor: { type: Number, default: 0, min: 0 },
    swsMinor: { type: Number, default: 0, min: 0 },
    igstMinor: { type: Number, default: 0, min: 0 },
  },
  { _id: false },
);

const CustomsEntrySchema = new Schema<ICustomsEntry>(
  {
    tenantId: { type: String, required: true, index: true },
    entryNumber: { type: String, required: true },
    declarationType: { type: String, enum: ["import", "export", "transit"], default: "import" },
    shipmentId: { type: Schema.Types.ObjectId, ref: "LogisticsShipment", index: true },
    transferId: { type: Schema.Types.ObjectId, ref: "InventoryTransfer", index: true },
    customsAuthorityPartyId: { type: Schema.Types.ObjectId, ref: "Party" },
    customsOffice: { type: String, required: true },
    portCode: { type: String },
    country: { type: String, default: "IN" },
    currency: { type: String, default: "INR" },
    assessableValueMinor: { type: Number, default: 0, min: 0 },
    bcdMinor: { type: Number, default: 0, min: 0 },
    swsMinor: { type: Number, default: 0, min: 0 },
    igstMinor: { type: Number, default: 0, min: 0 },
    totalLandedDutyMinor: { type: Number, default: 0, min: 0 },
    totalPayableMinor: { type: Number, default: 0, min: 0 },
    items: { type: [CustomsItemSchema], default: [] },
    state: { type: String, enum: CUSTOMS_ENTRY_STATES, default: "draft", index: true },
    assessedAt: { type: Date },
    paidAt: { type: Date },
    clearedAt: { type: Date },
    assessedJournalId: { type: Schema.Types.ObjectId, ref: "JournalEntry" },
    paidJournalId: { type: Schema.Types.ObjectId, ref: "JournalEntry" },
    legacyClearanceId: { type: Schema.Types.ObjectId },
    dims: { type: Map, of: String },
  },
  { timestamps: true },
);

CustomsEntrySchema.index({ tenantId: 1, entryNumber: 1 }, { unique: true });
CustomsEntrySchema.index({ tenantId: 1, state: 1, createdAt: -1 });

const CustomsEntry: Model<ICustomsEntry> =
  (mongoose.models.CustomsEntry as Model<ICustomsEntry>) ||
  mongoose.model<ICustomsEntry>("CustomsEntry", CustomsEntrySchema, "logistics_customs_entries");

export default CustomsEntry;

