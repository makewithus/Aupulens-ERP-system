import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * PRC-01 (Cross-module 05 pp. 2, 7): Request for Quotation (`purchase_rfqs`).
 */
export const RFQ_STATES = ["draft", "sent", "closed", "awarded", "cancelled"] as const;
export type RfqState = (typeof RFQ_STATES)[number];

export interface IRfqLine {
  _id?: mongoose.Types.ObjectId;
  itemId?: mongoose.Types.ObjectId;
  description: string;
  qty: number;
  uom: string;
  targetUnitPriceMinor?: number;
  requisitionLineId?: mongoose.Types.ObjectId;
}

export interface IRfqReplyLine {
  lineRef: mongoose.Types.ObjectId;
  unitPriceMinor: number;
  leadTimeDays: number;
}

export interface IRfqReply {
  _id?: mongoose.Types.ObjectId;
  partyId: mongoose.Types.ObjectId;
  lines: IRfqReplyLine[];
  terms?: string;
  receivedAt: Date;
  docBlobId?: mongoose.Types.ObjectId;
}

export interface IPurchaseRfq extends Document {
  tenantId: string;
  number: string;
  requisitionIds: mongoose.Types.ObjectId[];
  invitedPartyIds: mongoose.Types.ObjectId[];
  lines: IRfqLine[];
  replies: IRfqReply[];
  awardedPartyId?: mongoose.Types.ObjectId;
  awardReason?: string;
  poId?: mongoose.Types.ObjectId;
  state: RfqState;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const RfqLineSchema = new Schema<IRfqLine>(
  {
    itemId: { type: Schema.Types.ObjectId },
    description: { type: String, required: true, trim: true },
    qty: { type: Number, required: true, gt: 0 },
    uom: { type: String, default: "PCS", trim: true },
    targetUnitPriceMinor: { type: Number, min: 0 },
    requisitionLineId: { type: Schema.Types.ObjectId },
  },
  { _id: true },
);

const RfqReplySchema = new Schema<IRfqReply>(
  {
    partyId: { type: Schema.Types.ObjectId, required: true },
    lines: [
      {
        lineRef: { type: Schema.Types.ObjectId, required: true },
        unitPriceMinor: { type: Number, required: true, min: 0 },
        leadTimeDays: { type: Number, default: 7, min: 0 },
      },
    ],
    terms: { type: String, trim: true },
    receivedAt: { type: Date, default: Date.now },
    docBlobId: { type: Schema.Types.ObjectId },
  },
  { _id: true },
);

const PurchaseRfqSchema = new Schema<IPurchaseRfq>(
  {
    tenantId: { type: String, required: true, index: true },
    number: { type: String, required: true, trim: true },
    requisitionIds: [{ type: Schema.Types.ObjectId, ref: "PurchaseRequisition" }],
    invitedPartyIds: [{ type: Schema.Types.ObjectId }],
    lines: { type: [RfqLineSchema], default: [] },
    replies: { type: [RfqReplySchema], default: [] },
    awardedPartyId: { type: Schema.Types.ObjectId },
    awardReason: { type: String, trim: true },
    poId: { type: Schema.Types.ObjectId, ref: "PurchaseOrder" },
    state: { type: String, enum: RFQ_STATES, default: "draft", required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { collection: "purchase_rfqs", timestamps: true },
);

PurchaseRfqSchema.index({ tenantId: 1, number: 1 }, { unique: true });
PurchaseRfqSchema.index({ tenantId: 1, state: 1, createdAt: -1 });

const PurchaseRfq: Model<IPurchaseRfq> =
  (mongoose.models.PurchaseRfq as Model<IPurchaseRfq>) ||
  mongoose.model<IPurchaseRfq>("PurchaseRfq", PurchaseRfqSchema);

export default PurchaseRfq;

