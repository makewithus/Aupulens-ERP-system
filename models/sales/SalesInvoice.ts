import mongoose, { Schema, Document, Model } from "mongoose";
import { SalesInvoiceStatus, SALES_INVOICE_STATUS_VALUES, SALES_INVOICE_STATUS } from "@/lib/constants/statuses";

export interface ISalesInvoiceLineItem {
  _id?: mongoose.Types.ObjectId;
  itemId?: string; // Ref Item/Product
  salesOrderLineId?: mongoose.Types.ObjectId;
  deliveryMoveIds?: mongoose.Types.ObjectId[];
  accountId?: mongoose.Types.ObjectId;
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
  taxReference?: {
    sourceId?: string;
    effectiveDate?: string;
    description?: string;
  };
  gross?: number;
  lineDiscountAmount?: number;
  taxableValue?: number;
  taxAmount?: number;
  lineTotal: number;
}

export interface ISalesInvoicePayment {
  notes?: string;
  amount: number;
  date: Date;
  mode: string; // Cash, Bank, UPI, etc.
  paymentId?: mongoose.Types.ObjectId; // ref Payment — set when raised from the Payments tab, absent on legacy rows
}

export interface ISalesInvoice extends Document {
  tenantId: string;
  number: string; // prefix + seq
  type: string; // Regular, Bill of Supply
  customerId?: mongoose.Types.ObjectId;
  partyId?: mongoose.Types.ObjectId;
  salesOrderId?: mongoose.Types.ObjectId;
  deliveryTransferIds?: mongoose.Types.ObjectId[];
  deliveryMoveIds?: mongoose.Types.ObjectId[];
  invoiceDate: Date;
  dueDate: Date;
  sourceQuoteId?: mongoose.Types.ObjectId;
  currencyId?: string;
  exchangeRate?: number;
  reference?: string;
  placeOfSupply?: string;
  companyGstin?: string;
  customerGstin?: string;
  exportUnderLut?: boolean;
  lutNumber?: string;
  lutValidTo?: Date;
  isCreditNote?: boolean;
  isHistoryOnly?: boolean;
  creditNoteReason?: string;
  agreedBeforeSupply?: boolean;
  originalInvoiceId?: mongoose.Types.ObjectId;
  einvoice?: {
    /** "test": numbers from a sandbox GSP, never registered with the portal. */
    status?: "pending" | "generated" | "cancelled" | "failed" | "test";
    irn?: string;
    ackNo?: string;
    ackDate?: string;
    signedQrCode?: string;
    cancelDate?: string;
    ewbNo?: string;
    ewbDate?: string;
    validUpto?: string;
    lastError?: string;
  };

  lineItems: ISalesInvoiceLineItem[];
  itemLevelDiscountPercent?: number;
  additionalCharges: { name: string; amount: number; isTaxable: boolean }[];
  extraDiscount: number;
  extraDiscountMode: "percent" | "amount";
  roundOff: boolean;
  taxableAmount: number;
  totalDiscount: number;
  totalAmount: number;
  
  taxes: {
    tds: number;
    tcs: number;
    gstBreakup: { label: string; amount: number }[];
  };
  
  bankAccountId?: mongoose.Types.ObjectId;
  payments: ISalesInvoicePayment[];
  markedFullyPaid: boolean;
  signatureId?: string;
  
  notes?: string;
  terms?: string;
  eWaybill: boolean;
  eInvoice: boolean;
  
  attachments: { name: string; url: string }[];
  coupons: string[];
  templateId?: mongoose.Types.ObjectId;
  templateKey: string;
  
  status: SalesInvoiceStatus;
  createdBy?: mongoose.Types.ObjectId;

  // GL integration (Issue #9) — mirrors Payment.journalEntryIds/postedSnapshot.
  // Revenue/Receivable/GST/TCS/TDS are posted once the invoice leaves draft,
  // diffed against postedSnapshot on every subsequent save so edits reclass
  // rather than double-post, and reversed (mirror entry) if it goes back to
  // draft or is cancelled.
  journalEntryIds?: mongoose.Types.ObjectId[];
  postedSnapshot?: {
    taxableAmount: number;
    totalTax: number;
    tcsAmount: number;
    tdsAmount: number;
    cgst?: number;
    sgst?: number;
    igst?: number;
    roundOffAmount?: number;
    exchangeRate?: number;
  };

  createdAt: Date;
  updatedAt: Date;
}

const SalesInvoiceSchema = new Schema<ISalesInvoice>(
  {
    tenantId: { type: String, required: true },
    number: { type: String, required: true },
    type: { type: String, default: "Regular" },
    customerId: { type: Schema.Types.ObjectId, ref: "Customer" },
    partyId: { type: Schema.Types.ObjectId, ref: "Party", index: true },
    salesOrderId: { type: Schema.Types.ObjectId, ref: "SaleOrder", index: true },
    deliveryTransferIds: [{ type: Schema.Types.ObjectId, ref: "InventoryTransfer" }],
    deliveryMoveIds: [{ type: Schema.Types.ObjectId, ref: "StockLedgerMove" }],
    invoiceDate: { type: Date, default: Date.now },
    dueDate: { type: Date, default: Date.now },
    sourceQuoteId: { type: Schema.Types.ObjectId, ref: "SalesQuotation" },
    currencyId: { type: String, default: "INR", trim: true, uppercase: true },
    exchangeRate: { type: Number },
    reference: { type: String },
    placeOfSupply: { type: String },
    companyGstin: { type: String },
    customerGstin: { type: String },
    exportUnderLut: { type: Boolean, default: false },
    lutNumber: { type: String },
    lutValidTo: { type: Date },
    isCreditNote: { type: Boolean, default: false },
    isHistoryOnly: { type: Boolean, default: false, index: true },
    creditNoteReason: { type: String },
    agreedBeforeSupply: { type: Boolean, default: false },
    originalInvoiceId: { type: Schema.Types.ObjectId, ref: "SalesInvoice" },
    einvoice: {
      status: { type: String, enum: ["pending", "generated", "cancelled", "failed", "test"] },
      irn: String,
      ackNo: String,
      ackDate: String,
      signedQrCode: String,
      cancelDate: String,
      ewbNo: String,
      ewbDate: String,
      validUpto: String,
      lastError: String,
    },

    lineItems: [
      {
        itemId: { type: Schema.Types.ObjectId, ref: "Item" },
        salesOrderLineId: { type: Schema.Types.ObjectId },
        deliveryMoveIds: [{ type: Schema.Types.ObjectId, ref: "StockLedgerMove" }],
        accountId: { type: Schema.Types.ObjectId, ref: "Account" },
        name: { type: String, required: true },
        description: { type: String },
        qty: { type: Number, required: true, min: 1 },
        unit: { type: String, trim: true },
        unitPrice: { type: Number, required: true, min: 0 },
        discount: { type: Number, default: 0 },
        discountMode: { type: String, enum: ["percent", "amount"], default: "percent" },
        taxRate: { type: Number, default: 0 },
        hsn: { type: String },
        gstTreatment: { type: String },
        taxReference: {
          sourceId: { type: String },
          effectiveDate: { type: String },
          description: { type: String },
        },
        gross: { type: Number },
        lineDiscountAmount: { type: Number },
        taxableValue: { type: Number },
        taxAmount: { type: Number },
        lineTotal: { type: Number, required: true },
      },
    ],
    itemLevelDiscountPercent: { type: Number },
    additionalCharges: [
      {
        name: { type: String, required: true },
        amount: { type: Number, required: true },
        isTaxable: { type: Boolean, default: false },
      },
    ],
    extraDiscount: { type: Number, default: 0 },
    extraDiscountMode: { type: String, enum: ["percent", "amount"], default: "amount" },
    roundOff: { type: Boolean, default: false },
    taxableAmount: { type: Number, required: true },
    totalDiscount: { type: Number, default: 0 },
    totalAmount: { type: Number, required: true },
    
    taxes: {
      tds: { type: Number, default: 0 },
      tcs: { type: Number, default: 0 },
      gstBreakup: [
        {
          label: { type: String, required: true },
          amount: { type: Number, required: true },
        },
      ],
    },
    
    bankAccountId: { type: Schema.Types.ObjectId, ref: "BankAccount" },
    payments: [
      {
        notes: { type: String },
        amount: { type: Number, required: true },
        date: { type: Date, default: Date.now },
        mode: { type: String, required: true },
        paymentId: { type: Schema.Types.ObjectId, ref: "Payment" },
      },
    ],
    markedFullyPaid: { type: Boolean, default: false },
    signatureId: { type: String },
    
    notes: { type: String },
    terms: { type: String },
    eWaybill: { type: Boolean, default: false },
    eInvoice: { type: Boolean, default: false },
    
    attachments: [
      {
        name: { type: String, required: true },
        url: { type: String, required: true },
      },
    ],
    coupons: [{ type: String }],
    templateId: { type: Schema.Types.ObjectId, ref: "InvoiceTemplate" },
    templateKey: { type: String, default: "modern" },
    
    status: { type: String, enum: SALES_INVOICE_STATUS_VALUES, default: SALES_INVOICE_STATUS.DRAFT },
    createdBy: { type: Schema.Types.ObjectId, ref: "User" },

    journalEntryIds: [{ type: Schema.Types.ObjectId, ref: "JournalEntry" }],
    postedSnapshot: {
      type: new Schema(
        {
          taxableAmount: { type: Number, required: true },
          totalTax: { type: Number, required: true },
          tcsAmount: { type: Number, required: true },
          tdsAmount: { type: Number, required: true },
          cgst: Number, sgst: Number, igst: Number, roundOffAmount: Number, exchangeRate: Number,
        },
        { _id: false },
      ),
      required: false,
    },
  },
  { timestamps: true }
);

SalesInvoiceSchema.index({ tenantId: 1, sourceQuoteId: 1 }, { unique: true, partialFilterExpression: { sourceQuoteId: { $type: "objectId" } } });

// Enforce unique invoice number per tenant
SalesInvoiceSchema.index({ tenantId: 1, number: 1 }, { unique: true });
// Perf: list queries filter by tenant and sort newest-first (invoiceDate, createdAt).
SalesInvoiceSchema.index({ tenantId: 1, invoiceDate: -1, createdAt: -1 });
SalesInvoiceSchema.index({ tenantId: 1, status: 1 });
// The "unpaid invoices" picker (used by Payments' "pick invoices to pay"
// flow) filters {tenantId,status:{$in:[...]}} then sorts by
// {invoiceDate,createdAt} — the plain {tenantId,status} index above doesn't
// cover that sort.
SalesInvoiceSchema.index({ tenantId: 1, status: 1, invoiceDate: -1, createdAt: -1 });
SalesInvoiceSchema.index({ tenantId: 1, status: 1, totalAmount: -1 });
SalesInvoiceSchema.index({ tenantId: 1, status: 1, dueDate: 1 });

export const SalesInvoice =
  (mongoose.models.SalesInvoice as Model<ISalesInvoice>) || mongoose.model<ISalesInvoice>("SalesInvoice", SalesInvoiceSchema);
