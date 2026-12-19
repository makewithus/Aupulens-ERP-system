import mongoose, { Model, Schema } from "mongoose";
import {
  DOC_INTEL_STATUS,
  DOC_INTEL_TYPE_VALUES,
  type DocIntelStatus,
  type DocIntelType,
} from "@/lib/docIntel/extractionSchemas";
import { DOC_KIND_VALUES, type DocKind } from "@/lib/docIntel/docKinds";

/**
 * One document processed by Document Intelligence: the upload metadata, the
 * structured extraction (editable by the reviewer), review status, and — once
 * confirmed — a pointer to the record that was created from it.
 *
 * The original file bytes are NOT stored here; only the extracted structure is.
 * (Attaching the source file to the created record is the documented next
 * increment; storing large binaries on this doc would blow the 16MB ceiling.)
 */

export interface IExtractedDocument extends mongoose.Document {
  tenantId: string;
  docType: DocIntelType | DocKind;
  fileName: string;
  status: DocIntelStatus;
  /** The coerced extraction, mutated in place when the reviewer edits fields. */
  extraction: Record<string, unknown>;
  aiConfidence: number;
  createdRecordModel?: string; // e.g. "Invoice"
  createdRecordId?: mongoose.Types.ObjectId;
  rejectedReason?: string;
  createdBy: mongoose.Types.ObjectId;
  /** SHA-256 of the uploaded file's bytes, hashed at upload time (docs/ai/BRIEF-02-BATCH-A.md
   *  AI-01 step 1) — the only point the raw bytes exist, since this document never stores them. */
  fileHash?: string;
  /** AIG-08: the text looked like instructions to the model; nothing is drafted from it automatically. */
  promptInjectionFlagged?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const ExtractedDocumentSchema = new Schema<IExtractedDocument>(
  {
    tenantId: { type: String, required: true, index: true },
    docType: { type: String, enum: [...DOC_INTEL_TYPE_VALUES, ...DOC_KIND_VALUES], required: true },
    fileName: { type: String, default: "" },
    status: {
      type: String,
      enum: Object.values(DOC_INTEL_STATUS),
      default: DOC_INTEL_STATUS.EXTRACTED,
    },
    extraction: { type: Schema.Types.Mixed, default: {} },
    aiConfidence: { type: Number, default: 0 },
    createdRecordModel: { type: String },
    createdRecordId: { type: Schema.Types.ObjectId },
    rejectedReason: { type: String },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    fileHash: { type: String },
    promptInjectionFlagged: { type: Boolean },
  },
  { timestamps: true },
);

ExtractedDocumentSchema.index({ tenantId: 1, createdAt: -1 });
ExtractedDocumentSchema.index({ tenantId: 1, fileHash: 1 });

const ExtractedDocument: Model<IExtractedDocument> =
  (mongoose.models.ExtractedDocument as Model<IExtractedDocument>) ||
  mongoose.model<IExtractedDocument>("ExtractedDocument", ExtractedDocumentSchema);

export default ExtractedDocument;
