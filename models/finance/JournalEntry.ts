import mongoose, { Schema, Document, Model } from "mongoose";
import { JournalLineSchema, MonetarySummarySchema } from "../shared/FinanceBase";
import {
  DOCUMENT_STATUS_VALUES,
  DOCUMENT_STATUS,
  type DocumentStatus,
  VOUCHER_TYPE_VALUES,
  VOUCHER_STATUS_VALUES,
  VOUCHER_STATUS,
  type VoucherType,
  type VoucherStatus,
} from "@/lib/constants/statuses";

export interface IJournalEntry extends Document {
  header: {
    name: string;
    date: Date;
    ref?: string;
    chequeNumber?: string;
    journalType: "sale" | "purchase" | "cash" | "bank" | "general" | "opening"; // "opening": COA-08 opening balances, posted only by lib/accounting/openingBalances.ts
  };
  // ─── Voucher-driven accounting fields ───
  voucherType?: VoucherType;
  voucherStatus: VoucherStatus;
  approvalRequired: boolean;
  validatedAt?: Date;
  validatedBy?: mongoose.Types.ObjectId;
  approvalDetails?: {
    approvedBy?: mongoose.Types.ObjectId;
    approvedAt?: Date;
    rejectedBy?: mongoose.Types.ObjectId;
    rejectedAt?: Date;
    reason?: string;
  };
  ledgerUpdatedAt?: Date;
  // Audit trail for the semantic-validation override path (Issue #2) — set
  // when a user explicitly pushed through a non-standard ledger-category
  // pairing (e.g. Expense directly against Equity) that applySemanticRulesAndClassify()
  // would otherwise block.
  semanticOverride?: {
    applied: boolean;
    warning?: string;
    reason?: string;
  };
  /** JRN-02: a manual correction of an account a module normally owns, and why it was made. */
  isAdjustment?: boolean;
  adjustmentReason?: string;
  /** JRN-03: the business day (YYYY-MM-DD) this journal is to be reversed on; lib/accounting/scheduledReversals.ts posts it. */
  reverseOn?: string;
  // ─── Posting guard (PRD §66.3, ACC-05): written by lib/accounting/posting.ts, never from a request ───
  origin?: string; // module that wrote the journal (registry SourceModule)
  payrollRunId?: mongoose.Types.ObjectId; // §67.10 D2: the Payroll run a payroll journal posts
  closingOfFY?: string; // ACC-15: the fiscal year ("2025-26") this journal closes; set only by lib/accounting/yearEndClose.ts
  // INT-04 (AC-INT-04b): a Connect journal's raw event, provider object and posting-rule version; set only by lib/connect/postEvents.ts
  rawEventId?: mongoose.Types.ObjectId;
  providerObjectId?: string;
  ruleVersion?: number;
  // LED-03: postEvent() idempotency, source trace, rule link and actor attribution
  idempotencyKey?: string;
  payloadHash?: string;
  ruleId?: mongoose.Types.ObjectId;
  source?: {
    eventId?: string;
    eventType?: string;
    module?: string;
    docId?: string;
    docNumber?: string;
  };
  actors?: {
    requestedBy?: { kind: string; id: string; name?: string };
    approvedBy?: { kind: string; id: string; name?: string };
    postedBy?: { kind: string; id: string; name?: string };
  };
  proposalId?: mongoose.Types.ObjectId;
  guard?: { mode: string; status: string; rules: string[]; checkedAt: Date };
  ruleFlags?: Array<{
    rule: string;
    line: number | null;
    accountId?: string;
    message: string;
    clearedBy?: mongoose.Types.ObjectId;
    reason?: string;
    clearedAt?: Date;
  }>;
  // ─── Existing fields ───
  lineIds: any[];
  totals: any;
  status: DocumentStatus;
  chatter: any[];
  tenantId: string;
  createdBy?: mongoose.Types.ObjectId;
  isReversed?: boolean;
  reversalEntryId?: mongoose.Types.ObjectId;
  reversedEntryId?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const JournalEntrySchema = new Schema<IJournalEntry>(
  {
    header: {
      name: { type: String, required: true },
      date: { type: Date, default: Date.now },
      ref: { type: String },
      chequeNumber: { type: String, trim: true },
      journalType: {
        type: String,
        enum: ["sale", "purchase", "cash", "bank", "general", "opening"],
        required: true,
      },
    },
    // ─── Voucher fields ───
    voucherType: {
      type: String,
      enum: VOUCHER_TYPE_VALUES,
    },
    voucherStatus: {
      type: String,
      enum: VOUCHER_STATUS_VALUES,
      default: VOUCHER_STATUS.DRAFT,
    },
    approvalRequired: { type: Boolean, default: false },
    validatedAt: { type: Date },
    validatedBy: { type: Schema.Types.ObjectId, ref: "User" },
    approvalDetails: {
      approvedBy: { type: Schema.Types.ObjectId, ref: "User" },
      approvedAt: { type: Date },
      rejectedBy: { type: Schema.Types.ObjectId, ref: "User" },
      rejectedAt: { type: Date },
      reason: { type: String },
    },
    ledgerUpdatedAt: { type: Date },
    semanticOverride: {
      applied: { type: Boolean, default: false },
      warning: { type: String },
      reason: { type: String },
    },
    isAdjustment: { type: Boolean },
    adjustmentReason: { type: String },
    reverseOn: { type: String },
    // ─── Existing fields ───
    origin: { type: String },
    payrollRunId: { type: Schema.Types.ObjectId, ref: "Payroll" },
    closingOfFY: { type: String },
    rawEventId: { type: Schema.Types.ObjectId, ref: "RawEvent" },
    providerObjectId: { type: String },
    ruleVersion: { type: Number },
    idempotencyKey: { type: String },
    payloadHash: { type: String },
    ruleId: { type: Schema.Types.ObjectId, ref: "PostingRule" },
    source: {
      eventId: { type: String },
      eventType: { type: String },
      module: { type: String },
      docId: { type: String },
      docNumber: { type: String },
    },
    actors: {
      requestedBy: { kind: { type: String }, id: { type: String }, name: { type: String } },
      approvedBy: { kind: { type: String }, id: { type: String }, name: { type: String } },
      postedBy: { kind: { type: String }, id: { type: String }, name: { type: String } },
    },
    proposalId: { type: Schema.Types.ObjectId },
    guard: {
      mode: { type: String },
      status: { type: String },
      rules: [{ type: String }],
      checkedAt: { type: Date },
    },
    ruleFlags: [
      {
        _id: false,
        rule: { type: String, required: true },
        line: { type: Number, default: null },
        accountId: { type: String },
        message: { type: String },
        clearedBy: { type: Schema.Types.ObjectId, ref: "User" },
        reason: { type: String },
        clearedAt: { type: Date },
      },
    ],
    lineIds: [JournalLineSchema],
    totals: MonetarySummarySchema,
    status: {
      type: String,
      enum: DOCUMENT_STATUS_VALUES,
      default: DOCUMENT_STATUS.DRAFT,
    },
    createdBy: { type: Schema.Types.ObjectId, ref: "User" },
    isReversed: { type: Boolean, default: false },
    reversalEntryId: { type: Schema.Types.ObjectId, ref: "JournalEntry" },
    reversedEntryId: { type: Schema.Types.ObjectId, ref: "JournalEntry" },
    chatter: [
      {
        authorId: { type: Schema.Types.ObjectId, ref: "User" },
        body: String,
        createdAt: { type: Date, default: Date.now },
      },
    ],
    tenantId: { type: String, required: true },
  },
  { timestamps: true },
);

// Ensure name is unique per tenant
JournalEntrySchema.index({ "header.name": 1, tenantId: 1 }, { unique: true });
JournalEntrySchema.index({ voucherType: 1, tenantId: 1 });
JournalEntrySchema.index({ voucherStatus: 1, tenantId: 1 });
JournalEntrySchema.index({ tenantId: 1, createdAt: -1 });
JournalEntrySchema.index({ tenantId: 1, "header.date": 1 });
JournalEntrySchema.index({ reverseOn: 1, tenantId: 1 }, { partialFilterExpression: { reverseOn: { $type: "string" } } });
// ACC-05/COA-06: the posting guard reads each account's posted balance; without this every posting scans the tenant's journals.
JournalEntrySchema.index({ tenantId: 1, "lineIds.accountId": 1, status: 1 });
// Every Finance report builder (lib/accounting/reports.ts) filters posted
// entries by tenantId+status and (mostly) a header.date range/sort — without
// this compound index those queries were full collection scans, the single
// biggest contributor to slow Finance page loads (hit by Summary, Analytics,
// Visualization, and every Reports sub-page).
JournalEntrySchema.index({ tenantId: 1, status: 1, "header.date": 1 });
JournalEntrySchema.index(
  { tenantId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $exists: true, $type: "string" } } },
);
JournalEntrySchema.index(
  { tenantId: 1, "source.docId": 1 },
  { partialFilterExpression: { "source.docId": { $exists: true } } },
);

const JournalEntry: Model<IJournalEntry> =
  (mongoose.models.JournalEntry as Model<IJournalEntry>) ||
  mongoose.model<IJournalEntry>("JournalEntry", JournalEntrySchema);

export default JournalEntry;
