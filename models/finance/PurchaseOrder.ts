import mongoose, { Schema, models, model, Model } from "mongoose";
import { MessageSchema } from "../shared/Common";
import {
  DOCUMENT_STATUS_VALUES,
  DOCUMENT_STATUS,
  type DocumentStatus,
} from "@/lib/constants/statuses";

export const PURCHASE_ORDER_EXTENDED_STATUSES = [
  ...DOCUMENT_STATUS_VALUES,
  "submitted",
  "sent",
  "partially_received",
  "received",
  "billed",
] as const;

export interface IPurchaseOrderLine {
  _id?: mongoose.Types.ObjectId;
  productId: mongoose.Types.ObjectId;
  itemId?: mongoose.Types.ObjectId;
  name: string;
  uom?: string;
  productQty: number;
  receivedQty: number;
  billedQty: number;
  priceUnit: number;
  unitPriceMinor?: number;
  discountPct?: number;
  gstRate?: number;
  tdsSection?: string;
  accountId?: mongoose.Types.ObjectId;
  tolerance?: { qtyPct: number; pricePct: number };
  dims?: Record<string, string>;
  requisitionLineId?: mongoose.Types.ObjectId;
  taxIds: any[];
  priceSubtotal: number;
}

export interface IPurchaseOrder extends mongoose.Document {
  tenantId: string;
  name: string; // PO/2026/0001
  partnerId: mongoose.Types.ObjectId; // Supplier stored as Customer or Vendor/Party doc
  partyId?: mongoose.Types.ObjectId;
  billToRegistrationId?: mongoose.Types.ObjectId;
  shipToWarehouseId?: mongoose.Types.ObjectId;
  placeOfSupply?: string;
  currency?: string;
  fxRate?: number;
  paymentTermDays?: number;
  requisitionId?: mongoose.Types.ObjectId;
  rfqId?: mongoose.Types.ObjectId;
  commitmentMinor?: number;
  sentAt?: Date;
  legacy?: boolean;
  source?: "manual" | "requisition" | "rfq" | "buyer_agent";
  dateOrder: Date;
  expectedDeliveryDate?: Date;
  orderLines: IPurchaseOrderLine[];
  totals: {
    amountUntaxed: number;
    amountTax: number;
    amountTotal: number;
    taxableMinor?: number;
    taxMinor?: number;
    totalMinor?: number;
  };
  status: DocumentStatus | "submitted" | "sent" | "partially_received" | "received" | "billed";
  invoiceIds?: mongoose.Types.ObjectId[];
  stockMoveIds?: mongoose.Types.ObjectId[];
  stockTransferIds?: mongoose.Types.ObjectId[];
  chatter: any[];
  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const PurchaseOrderSchema = new Schema<IPurchaseOrder>(
  {
    tenantId: { type: String, required: true, index: true },
    name: { type: String, required: true },
    // Vendors/suppliers are stored as Customer documents (Odoo res.partner pattern).
    // Do NOT change this ref to "Vendor" — the admin Vendor model is a separate entity
    // and all .populate("partnerId") calls expect Customer's field paths (header.name, etc.).
    partnerId: {
      type: Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
    },
    partyId: { type: Schema.Types.ObjectId },
    billToRegistrationId: { type: Schema.Types.ObjectId },
    shipToWarehouseId: { type: Schema.Types.ObjectId },
    placeOfSupply: { type: String, trim: true },
    currency: { type: String, default: "INR", trim: true },
    fxRate: { type: Number },
    paymentTermDays: { type: Number, default: 30 },
    requisitionId: { type: Schema.Types.ObjectId, ref: "PurchaseRequisition" },
    rfqId: { type: Schema.Types.ObjectId, ref: "PurchaseRfq" },
    commitmentMinor: { type: Number, min: 0 },
    sentAt: { type: Date },
    legacy: { type: Boolean, default: false },
    source: { type: String, enum: ["manual", "requisition", "rfq", "buyer_agent"], default: "manual" },
    dateOrder: { type: Date, default: Date.now },
    expectedDeliveryDate: { type: Date },
    orderLines: [
      {
        productId: {
          type: Schema.Types.ObjectId,
          ref: "Product",
          required: true,
        },
        itemId: { type: Schema.Types.ObjectId },
        name: { type: String, required: true },
        uom: { type: String, default: "PCS", trim: true },
        productQty: { type: Number, default: 1 },
        receivedQty: { type: Number, default: 0 },
        billedQty: { type: Number, default: 0 },
        priceUnit: { type: Number, required: true },
        unitPriceMinor: { type: Number },
        discountPct: { type: Number, default: 0 },
        gstRate: { type: Number, default: 0 },
        tdsSection: { type: String, trim: true },
        accountId: { type: Schema.Types.ObjectId, ref: "Account" },
        tolerance: {
          qtyPct: { type: Number, default: 0 },
          pricePct: { type: Number, default: 2 },
        },
        dims: { type: Schema.Types.Mixed },
        requisitionLineId: { type: Schema.Types.ObjectId },
        taxIds: [{ type: Schema.Types.Mixed }],
        priceSubtotal: { type: Number, required: true },
      },
    ],
    totals: {
      amountUntaxed: { type: Number, default: 0 },
      amountTax: { type: Number, default: 0 },
      amountTotal: { type: Number, default: 0 },
      taxableMinor: { type: Number },
      taxMinor: { type: Number },
      totalMinor: { type: Number },
    },
    status: {
      type: String,
      enum: PURCHASE_ORDER_EXTENDED_STATUSES,
      default: DOCUMENT_STATUS.DRAFT,
    },
    invoiceIds: [{ type: Schema.Types.ObjectId, ref: "Invoice" }],
    stockMoveIds: [{ type: Schema.Types.ObjectId, ref: "StockMove" }],
    stockTransferIds: [{ type: Schema.Types.ObjectId, ref: "StockTransfer" }],
    chatter: [MessageSchema],
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true },
);

PurchaseOrderSchema.index({ tenantId: 1, name: 1 }, { unique: true });
PurchaseOrderSchema.index({ partnerId: 1 });
PurchaseOrderSchema.index({ status: 1 });
PurchaseOrderSchema.index({ tenantId: 1, dateOrder: 1 });

const PurchaseOrder: Model<IPurchaseOrder> =
  (models.PurchaseOrder as Model<IPurchaseOrder>) ||
  model<IPurchaseOrder>("PurchaseOrder", PurchaseOrderSchema);

export default PurchaseOrder;
