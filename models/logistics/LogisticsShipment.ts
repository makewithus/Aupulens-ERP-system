import mongoose, { Schema, type Document, type Model } from "mongoose";

export const LOGISTICS_SHIPMENT_STATES = [
  "draft",
  "booked",
  "in_transit",
  "customs_hold",
  "cleared",
  "out_for_delivery",
  "delivered",
  "cancelled",
] as const;
export type LogisticsShipmentState = (typeof LOGISTICS_SHIPMENT_STATES)[number];

export interface ITrackingEvent {
  status: string;
  location?: string;
  message?: string;
  at: Date;
  externalEventId?: string;
}

export interface ILogisticsShipment extends Document {
  tenantId: string;
  shipmentNumber: string;
  mode: "air" | "sea" | "road" | "rail" | "courier";
  direction: "inbound" | "outbound" | "drop";
  carrierPartyId?: mongoose.Types.ObjectId;
  customerPartyId?: mongoose.Types.ObjectId;
  transferId?: mongoose.Types.ObjectId;
  poId?: mongoose.Types.ObjectId;
  soId?: mongoose.Types.ObjectId;
  customsEntryId?: mongoose.Types.ObjectId;
  origin: string;
  destination: string;
  awbNumber?: string;
  ewayBillNo?: string;
  ewayBillValidTo?: Date;
  goodsValueMinor: number;
  freightAmountMinor: number;
  gstMinor: number;
  freightBillJournalId?: mongoose.Types.ObjectId;
  currency: string;
  state: LogisticsShipmentState;
  dispatchedAt?: Date;
  deliveredAt?: Date;
  estimatedDelivery?: Date;
  computedTransitHours?: number | null;
  trackingEvents: ITrackingEvent[];
  hsCodes: string[];
  dims?: Record<string, string>;
  legacyShipmentId?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const TrackingEventSchema = new Schema<ITrackingEvent>(
  {
    status: { type: String, required: true },
    location: { type: String },
    message: { type: String },
    at: { type: Date, required: true },
    externalEventId: { type: String },
  },
  { _id: false },
);

const LogisticsShipmentSchema = new Schema<ILogisticsShipment>(
  {
    tenantId: { type: String, required: true, index: true },
    shipmentNumber: { type: String, required: true },
    mode: { type: String, enum: ["air", "sea", "road", "rail", "courier"], default: "road" },
    direction: { type: String, enum: ["inbound", "outbound", "drop"], default: "outbound" },
    carrierPartyId: { type: Schema.Types.ObjectId, ref: "Party", index: true },
    customerPartyId: { type: Schema.Types.ObjectId, ref: "Party", index: true },
    transferId: { type: Schema.Types.ObjectId, ref: "InventoryTransfer", index: true },
    poId: { type: Schema.Types.ObjectId, ref: "PurchaseOrder" },
    soId: { type: Schema.Types.ObjectId, ref: "SaleOrder" },
    customsEntryId: { type: Schema.Types.ObjectId, ref: "CustomsEntry" },
    origin: { type: String, required: true },
    destination: { type: String, required: true },
    awbNumber: { type: String },
    ewayBillNo: { type: String },
    ewayBillValidTo: { type: Date },
    goodsValueMinor: { type: Number, default: 0, min: 0 },
    freightAmountMinor: { type: Number, default: 0, min: 0 },
    gstMinor: { type: Number, default: 0, min: 0 },
    freightBillJournalId: { type: Schema.Types.ObjectId, ref: "JournalEntry" },
    currency: { type: String, default: "INR" },
    state: { type: String, enum: LOGISTICS_SHIPMENT_STATES, default: "draft", index: true },
    dispatchedAt: { type: Date },
    deliveredAt: { type: Date },
    estimatedDelivery: { type: Date },
    computedTransitHours: { type: Number, default: null },
    trackingEvents: { type: [TrackingEventSchema], default: [] },
    hsCodes: { type: [String], default: [] },
    dims: { type: Map, of: String },
    legacyShipmentId: { type: Schema.Types.ObjectId },
  },
  { timestamps: true },
);

LogisticsShipmentSchema.index({ tenantId: 1, shipmentNumber: 1 }, { unique: true });
LogisticsShipmentSchema.index({ tenantId: 1, state: 1, createdAt: -1 });

const LogisticsShipment: Model<ILogisticsShipment> =
  (mongoose.models.LogisticsShipment as Model<ILogisticsShipment>) ||
  mongoose.model<ILogisticsShipment>("LogisticsShipment", LogisticsShipmentSchema, "logistics_shipments");

export default LogisticsShipment;

