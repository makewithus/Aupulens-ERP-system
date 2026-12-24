import mongoose, { Schema, Document, Model } from "mongoose";
import "@/models/finance/Account";
import "@/models/sales/Customer";
import "@/models/inventory/Product";
import "@/models/admin/Vendor";
import {
  DOCUMENT_STATUS_VALUES,
  DOCUMENT_STATUS,
  PAYMENT_STATE_VALUES,
  PAYMENT_STATE,
  type DocumentStatus,
  type PaymentState,
} from "@/lib/constants/statuses";

export interface IInvoiceLine {
  productId: mongoose.Types.ObjectId;
  name: string; // Description
  quantity: number;
  priceUnit: number;
  priceSubtotal: number;
  taxIds: number[]; // Array of tax IDs (consistent with SO)
  accountId?: mongoose.Types.ObjectId; // Income/Expense Account
  discount?: number;
  taxRate?: number;
  hsnSacCode?: string;
  gstTreatment?: string;
  taxReference?: {
    sourceId?: string;
    effectiveDate?: string;
    description?: string;
  };
  taxComparison?: {
    status: "matched" | "mismatch" | "not_applicable";
    differences: string[];
    product?: {
      hsnSacCode?: string;
      gstRate?: number;
      gstTreatment?: string;
    };
    supplier?: {
      hsnSacCode?: string;
      gstRate?: number;
      gstTreatment?: string;
    };
  };
  poLineId?: mongoose.Types.ObjectId;
  receiptMoveIds?: mongoose.Types.ObjectId[];
  grniClearedMinor?: number;
  priceVarianceMinor?: number;
  tdsSection?: string;
  itcBlocked17_5?: boolean;
  dims?: Record<string, string>;
  taxComparisonDecision?: "supplier" | "product" | "manual";
}

export interface IInvoice extends Document {
  tenantId?: string;
  name: string; // INV/2026/001 or Draft
  partnerId: mongoose.Types.ObjectId;
  vendorId?: mongoose.Types.ObjectId;
  migrationVendorSourceId?: string;
  migrationOriginalBillNumber?: string;
  invoiceDate: Date;
  dueDate: Date;
  state: DocumentStatus;
  moveType: "out_invoice" | "in_invoice" | "out_refund" | "in_refund"; // Odoo style: out_invoice = Customer Invoice

  // Lines
  invoiceLines: IInvoiceLine[];

  // Accounting / payments
  currencyId: string; // e.g. "INR"
  exchangeRate?: number; // base currency units per 1 unit of currencyId (1 for INR)
  journalId?: mongoose.Types.ObjectId; // Optional for now
  receivableAccountId?: mongoose.Types.ObjectId; // For Customer Invoice
  payableAccountId?: mongoose.Types.ObjectId; // For Vendor Bill

  // Source linking
  sourceDocument?: string; // e.g. SO-2026-001
  sourceId?: mongoose.Types.ObjectId; // Reference to SaleOrder ID

  // Totals
  amountUntaxed: number;
  amountTax: number;
  gstInputEligible?: boolean;
  supplierState?: string;
  placeOfSupply?: string;
  amountTotal: number;
  amountResidual: number; // Amount due
  isHistoryOnly?: boolean;

  paymentState: PaymentState;
  poReference?: string;
  purchaseOrderId?: mongoose.Types.ObjectId;
  grnReference?: string;
  poMatchType?: "2_way" | "3_way";
  poMatchStatus?: "pending" | "matched" | "mismatch" | "hold" | "overridden";
  poMatchDetails?: Record<string, unknown>;
  journalEntryId?: mongoose.Types.ObjectId;
  /** Journals of the payments posted against this document. */
  paymentJournalIds?: mongoose.Types.ObjectId[];
  tdsSection?: string;
  tdsMinor?: number;
  rcmApplicable?: boolean;
  approvedBy?: mongoose.Types.ObjectId;
  approvedAt?: Date;
  taxMismatchStatus?: "matched" | "mismatch" | "not_applicable";
  manualReviewRequired?: boolean;
  discrepancyNotes?: string;
  paymentScheduledDate?: Date;
  paidDate?: Date;

  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const InvoiceSchema: Schema<IInvoice> = new Schema(
  {
    tenantId: { type: String },
    name: { type: String, default: "Draft", index: true },
    partnerId: { type: Schema.Types.ObjectId, ref: "Customer", required: true },
    vendorId: { type: Schema.Types.ObjectId, ref: "Vendor" },
    migrationVendorSourceId: { type: String, trim: true },
    migrationOriginalBillNumber: { type: String, trim: true },
    invoiceDate: { type: Date, default: Date.now },
    dueDate: { type: Date, default: Date.now },
    state: {
      type: String,
      enum: DOCUMENT_STATUS_VALUES,
      default: DOCUMENT_STATUS.DRAFT,
    },
    moveType: {
      type: String,
      enum: ["out_invoice", "in_invoice", "out_refund", "in_refund"],
      default: "out_invoice",
    },
    invoiceLines: [
      {
        productId: { type: Schema.Types.ObjectId, ref: "Product" },
        name: { type: String },
        quantity: { type: Number, default: 1 },
        priceUnit: { type: Number, default: 0 },
        priceSubtotal: { type: Number, default: 0 },
        taxIds: [{ type: Number }],
        accountId: { type: Schema.Types.ObjectId, ref: "Account" },
        discount: { type: Number, default: 0 },
        taxRate: { type: Number, min: 0, max: 100 },
        hsnSacCode: { type: String, trim: true },
        gstTreatment: { type: String },
        taxReference: {
          sourceId: { type: String },
          effectiveDate: { type: String },
          description: { type: String },
        },
        taxComparison: {
          status: { type: String, enum: ["matched", "mismatch", "not_applicable"] },
          differences: [{ type: String }],
          product: {
            hsnSacCode: { type: String },
            gstRate: { type: Number },
            gstTreatment: { type: String },
          },
          supplier: {
            hsnSacCode: { type: String },
            gstRate: { type: Number },
            gstTreatment: { type: String },
          },
        },
        poLineId: { type: Schema.Types.ObjectId },
        receiptMoveIds: [{ type: Schema.Types.ObjectId }],
        grniClearedMinor: { type: Number },
        grniClearedQty: { type: Number }, // unset on bills from the v2 purchase flow: the whole line quantity
        priceVarianceMinor: { type: Number },
        tdsSection: { type: String, trim: true },
        itcBlocked17_5: { type: Boolean, default: false },
        dims: { type: Schema.Types.Mixed },
        taxComparisonDecision: { type: String, enum: ["supplier", "product", "manual"] },
      },
    ],
    currencyId: { type: String, default: "INR" },
    exchangeRate: { type: Number, min: 0 }, // no default: lib/accounting/fxRate.ts decides, so a missing rate is never read as 1
    journalId: { type: Schema.Types.ObjectId, ref: "Journal" },
    receivableAccountId: { type: Schema.Types.ObjectId, ref: "Account" },
    payableAccountId: { type: Schema.Types.ObjectId, ref: "Account" },

    sourceDocument: { type: String },
    sourceId: { type: Schema.Types.ObjectId }, // Flexible ref

    amountUntaxed: { type: Number, default: 0 },
    amountTax: { type: Number, default: 0 },
    gstInputEligible: { type: Boolean, default: false },
    supplierState: String,
    placeOfSupply: String,
    amountTotal: { type: Number, default: 0 },
    amountResidual: { type: Number, default: 0 },
    isHistoryOnly: { type: Boolean, default: false, index: true },

    paymentState: {
      type: String,
      enum: PAYMENT_STATE_VALUES,
      default: PAYMENT_STATE.NOT_PAID,
    },
    poReference: { type: String },
    purchaseOrderId: { type: Schema.Types.ObjectId, ref: "PurchaseOrder" },
    grnReference: { type: String },
    poMatchType: {
      type: String,
      enum: ["2_way", "3_way"],
      default: "2_way",
    },
    poMatchStatus: {
      type: String,
      enum: ["pending", "matched", "mismatch", "hold", "overridden"],
      default: "pending",
    },
    poMatchDetails: { type: Schema.Types.Mixed },
    journalEntryId: { type: Schema.Types.ObjectId, ref: "JournalEntry" },
    paymentJournalIds: { type: [{ type: Schema.Types.ObjectId, ref: "JournalEntry" }], default: undefined },
    tdsSection: { type: String, trim: true },
    tdsMinor: { type: Number, default: 0 },
    rcmApplicable: { type: Boolean, default: false },
    approvedBy: { type: Schema.Types.ObjectId, ref: "User" },
    approvedAt: { type: Date },
    taxMismatchStatus: {
      type: String,
      enum: ["matched", "mismatch", "not_applicable"],
      default: "not_applicable",
    },
    manualReviewRequired: { type: Boolean, default: false },
    discrepancyNotes: { type: String },
    paymentScheduledDate: { type: Date },
    paidDate: { type: Date },

    createdBy: { type: Schema.Types.ObjectId, ref: "User" }, // Optional if system generated
  },
  { timestamps: true },
);

InvoiceSchema.index({ tenantId: 1, name: 1 }, { unique: true });
InvoiceSchema.index({ partnerId: 1 });
InvoiceSchema.index({ tenantId: 1, moveType: 1 });
InvoiceSchema.index({ tenantId: 1, state: 1 });
InvoiceSchema.index({ tenantId: 1, paymentState: 1 });
InvoiceSchema.index({ tenantId: 1, moveType: 1, state: 1 });
InvoiceSchema.index({ tenantId: 1, moveType: 1, paymentState: 1, invoiceDate: -1 });
InvoiceSchema.index({ tenantId: 1, moveType: 1, state: 1, invoiceDate: -1 });
InvoiceSchema.index({ tenantId: 1, invoiceDate: -1, createdAt: -1 });
InvoiceSchema.index({ tenantId: 1, createdAt: -1 });

const Invoice: Model<IInvoice> =
  (mongoose.models.Invoice as Model<IInvoice>) ||
  mongoose.model<IInvoice>("Invoice", InvoiceSchema);

export default Invoice;
