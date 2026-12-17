import mongoose, { Schema, Document, Model } from "mongoose";
import { QUOTE_STATUS_VALUES, QUOTE_STATUS, type QuoteStatus } from "@/lib/constants/statuses";

export const SALES_QUOTE_EXTENDED_STATUSES = [
  ...QUOTE_STATUS_VALUES,
  "pending_approval",
  "approved",
  "expired",
  "converted",
] as const;
export type SalesQuoteExtendedStatus = (typeof SALES_QUOTE_EXTENDED_STATUSES)[number];

export interface IQuoteLineItem {
  _id?: mongoose.Types.ObjectId;
  itemId?: mongoose.Types.ObjectId;
  name: string;
  description?: string;
  qty: number;
  unit?: string;
  unitPrice: number;
  discount: number;
  discountMode: "percent" | "amount";
  taxRate: number;
  hsn?: string;
  gstTreatment?: string;
  promisedDate?: Date;
  taxReference?: {
    sourceId?: string;
    effectiveDate?: string;
    description?: string;
  };
  lineTotal: number;
}

export interface ISalesQuotation extends Document {
  sourceAiProposalId?: mongoose.Types.ObjectId;
  tenantId: string;
  quoteNumber: string;
  customerId?: mongoose.Types.ObjectId;
  partyId?: mongoose.Types.ObjectId;
  opportunityId?: mongoose.Types.ObjectId;
  crmQuoteId?: mongoose.Types.ObjectId;
  priceListId?: mongoose.Types.ObjectId;
  currency?: string;
  version?: number;
  approvals?: {
    discount?: mongoose.Types.ObjectId;
  };
  reference?: string;
  quoteDate: Date;
  expiryDate?: Date;
  salesperson?: string;
  projectName?: string;
  subject?: string;

  lineItems: IQuoteLineItem[];
  itemLevelDiscountPercent?: number;
  extraDiscount: number;
  extraDiscountMode: "percent" | "amount";
  taxes: {
    mode: "none" | "tds" | "tcs";
    taxId?: mongoose.Types.ObjectId;
    rate: number;
    amount: number;
  };
  adjustment: number;
  taxableAmount: number;
  totalDiscount: number;
  totalAmount: number;

  customerNotes?: string;
  terms?: string;
  attachments: { name: string; url: string }[];
  templateKey: string;

  status: SalesQuoteExtendedStatus;
  convertedInvoiceId?: mongoose.Types.ObjectId;
  // Q2C pipeline: the sales order this quote became (or was generated from),
  // and any pipeline-only stage (discount approval / cancelled) the quote's
  // own status enum cannot express.
  saleOrderId?: mongoose.Types.ObjectId;
  pipelineStage?: string;
  isConverting?: boolean;
  conversionStartedAt?: Date;
  isConvertingToOrder?: boolean;
  orderConversionStartedAt?: Date;
  createdBy: mongoose.Types.ObjectId;

  createdAt: Date;
  updatedAt: Date;
}

const SalesQuotationSchema = new Schema<ISalesQuotation>(
  {
    sourceAiProposalId: { type: Schema.Types.ObjectId },
    tenantId: { type: String, required: true },
    quoteNumber: { type: String, required: true },
    customerId: { type: Schema.Types.ObjectId, ref: "Customer" },
    partyId: { type: Schema.Types.ObjectId, ref: "Party", index: true },
    opportunityId: { type: Schema.Types.ObjectId, ref: "CrmOpportunity", index: true },
    crmQuoteId: { type: Schema.Types.ObjectId, index: true },
    priceListId: { type: Schema.Types.ObjectId },
    currency: { type: String, default: "INR" },
    version: { type: Number, default: 1 },
    approvals: {
      discount: { type: Schema.Types.ObjectId, ref: "PlatformApprovalRequest" },
    },
    reference: { type: String },
    quoteDate: { type: Date, default: Date.now },
    expiryDate: { type: Date },
    salesperson: { type: String, trim: true },
    projectName: { type: String, trim: true },
    subject: { type: String },

    lineItems: [
      {
        itemId: { type: Schema.Types.ObjectId, ref: "Product" },
        name: { type: String, required: true },
        description: { type: String },
        qty: { type: Number, required: true, min: Number.MIN_VALUE, default: 1 },
        unit: { type: String, trim: true },
        unitPrice: { type: Number, required: true, min: 0, default: 0 },
        discount: { type: Number, default: 0 },
        discountMode: { type: String, enum: ["percent", "amount"], default: "percent" },
        taxRate: { type: Number, default: 0 },
        hsn: { type: String },
        gstTreatment: { type: String },
        promisedDate: { type: Date },
        taxReference: {
          sourceId: { type: String },
          effectiveDate: { type: String },
          description: { type: String },
        },
        lineTotal: { type: Number, required: true, default: 0 },
      },
    ],
    itemLevelDiscountPercent: { type: Number, default: 0 },
    extraDiscount: { type: Number, default: 0 },
    extraDiscountMode: { type: String, enum: ["percent", "amount"], default: "amount" },
    taxes: {
      mode: { type: String, enum: ["none", "tds", "tcs"], default: "none" },
      taxId: { type: Schema.Types.ObjectId, ref: "TaxRate" },
      rate: { type: Number, default: 0 },
      amount: { type: Number, default: 0 },
    },
    adjustment: { type: Number, default: 0 },
    taxableAmount: { type: Number, default: 0 },
    totalDiscount: { type: Number, default: 0 },
    totalAmount: { type: Number, default: 0 },

    customerNotes: { type: String, default: "Looking forward for your business." },
    terms: { type: String },
    attachments: [
      {
        name: { type: String, required: true },
        url: { type: String, required: true },
      },
    ],
    templateKey: { type: String, default: "spreadsheet" },

    status: { type: String, enum: SALES_QUOTE_EXTENDED_STATUSES, default: QUOTE_STATUS.DRAFT },
    convertedInvoiceId: { type: Schema.Types.ObjectId, ref: "SalesInvoice" },
    saleOrderId: { type: Schema.Types.ObjectId, ref: "SaleOrder" },
    pipelineStage: { type: String },
    isConverting: { type: Boolean, default: false },
    conversionStartedAt: Date,
    isConvertingToOrder: { type: Boolean, default: false },
    orderConversionStartedAt: Date,
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true },
);

SalesQuotationSchema.index({ tenantId: 1, sourceAiProposalId: 1 }, { unique: true, partialFilterExpression: { sourceAiProposalId: { $type: "objectId" } } });
SalesQuotationSchema.index({ tenantId: 1, quoteNumber: 1 }, { unique: true });
SalesQuotationSchema.index({ tenantId: 1, status: 1 });
SalesQuotationSchema.index({ tenantId: 1, customerId: 1 });
// The default quotes list (no status filter) sorts by createdAt with only a
// bare tenantId query — previously a full collection scan with no index at
// all covering that shape.
SalesQuotationSchema.index({ tenantId: 1, createdAt: -1 });

const SalesQuotation: Model<ISalesQuotation> =
  (mongoose.models.SalesQuotation as Model<ISalesQuotation>) ||
  mongoose.model<ISalesQuotation>("SalesQuotation", SalesQuotationSchema);

export default SalesQuotation;
