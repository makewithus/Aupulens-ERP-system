import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * PLT-05 (CM03 pp. 8, 33): append-only transition and creation audit log written inside the kernel transaction.
 * Never updated or deleted once written.
 */
export interface IDocumentAudit extends Document {
  tenantId: string;
  docType: string;
  docId: mongoose.Types.ObjectId;
  docNumber?: string;
  action: string;
  fromState: string | null;
  toState: string;
  actor: {
    kind: "user" | "agent" | "system";
    id: string;
    name?: string;
  };
  approvedBy?: {
    kind: "user" | "agent" | "system";
    id: string;
    name?: string;
  };
  proposalId?: string;
  reason?: string;
  idempotencyKey?: string;
  eventIds: mongoose.Types.ObjectId[];
  changedFields: string[];
  createdAt: Date;
}

const ActorSubSchema = new Schema(
  {
    kind: { type: String, enum: ["user", "agent", "system"], required: true },
    id: { type: String, required: true },
    name: { type: String },
  },
  { _id: false },
);

const DocumentAuditSchema = new Schema<IDocumentAudit>(
  {
    tenantId: { type: String, required: true },
    docType: { type: String, required: true },
    docId: { type: Schema.Types.ObjectId, required: true },
    docNumber: { type: String },
    action: { type: String, required: true },
    fromState: { type: String, default: null },
    toState: { type: String, required: true },
    actor: { type: ActorSubSchema, required: true },
    approvedBy: { type: ActorSubSchema },
    proposalId: { type: String },
    reason: { type: String },
    idempotencyKey: { type: String },
    eventIds: { type: [Schema.Types.ObjectId], default: [] },
    changedFields: { type: [String], default: [] },
  },
  {
    collection: "doc_audits",
    timestamps: { createdAt: true, updatedAt: false },
  },
);

DocumentAuditSchema.index({ tenantId: 1, docType: 1, docId: 1, createdAt: 1 });
DocumentAuditSchema.index({ tenantId: 1, docType: 1, docId: 1, action: 1, createdAt: 1 });

for (const hook of ["updateOne", "updateMany", "findOneAndUpdate", "deleteOne", "deleteMany", "findOneAndDelete"] as const) {
  DocumentAuditSchema.pre(hook, function () {
    throw new Error(`doc_audits is append-only; ${hook} is not allowed.`);
  });
}

const DocumentAudit: Model<IDocumentAudit> =
  (mongoose.models.DocumentAudit as Model<IDocumentAudit>) ||
  mongoose.model<IDocumentAudit>("DocumentAudit", DocumentAuditSchema);

export default DocumentAudit;

