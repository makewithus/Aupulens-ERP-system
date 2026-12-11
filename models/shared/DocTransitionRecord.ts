import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * PLT-05 (CM03 p. 8): per-tenant + docType + docId + action + idempotencyKey receipt written inside the
 * kernel transition transaction, making double-clicks and retried agent calls safe no-ops.
 */
export interface IDocTransitionRecord extends Document {
  tenantId: string;
  docType: string;
  docId: mongoose.Types.ObjectId;
  action: string;
  idempotencyKey: string;
  toState: string;
  auditId: mongoose.Types.ObjectId;
  eventIds: mongoose.Types.ObjectId[];
  createdAt: Date;
}

const DocTransitionRecordSchema = new Schema<IDocTransitionRecord>(
  {
    tenantId: { type: String, required: true },
    docType: { type: String, required: true },
    docId: { type: Schema.Types.ObjectId, required: true },
    action: { type: String, required: true },
    idempotencyKey: { type: String, required: true },
    toState: { type: String, required: true },
    auditId: { type: Schema.Types.ObjectId, ref: "DocumentAudit", required: true },
    eventIds: { type: [Schema.Types.ObjectId], default: [] },
  },
  {
    collection: "doc_transitions",
    timestamps: { createdAt: true, updatedAt: false },
  },
);

DocTransitionRecordSchema.index(
  { tenantId: 1, docType: 1, docId: 1, action: 1, idempotencyKey: 1 },
  { unique: true },
);

const DocTransitionRecord: Model<IDocTransitionRecord> =
  (mongoose.models.DocTransitionRecord as Model<IDocTransitionRecord>) ||
  mongoose.model<IDocTransitionRecord>("DocTransitionRecord", DocTransitionRecordSchema);

export default DocTransitionRecord;

