import mongoose, { Schema, type Document, type Model } from "mongoose";
import { AUDIT_GENESIS, auditHash } from "@/lib/audit/hash";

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
  /** PLT-14: set when an agent's action wrote this row (autonomous or approved at a checkpoint). */
  agent?: {
    agentId: string;
    autonomous: boolean;
    accountableOwnerId: string;
    agentRunId?: string;
    provider?: string;
    model?: string;
    promptVersion?: string;
    amountMinor?: number;
    trustKeys?: string[];
    undo?: { action: string; args?: Record<string, unknown> };
    decision?: { key: string; trigger: string; when?: unknown };
    preview?: Record<string, unknown>;
  };
  /** PLT-14: this row undid the autonomous action recorded in `undoOf`. */
  undoOf?: mongoose.Types.ObjectId;
  reasonCode?: string;
  /** SEC-01 / §69.4: object state before/after a change & optional request metadata; optional. */
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  requestId?: string;
  ip?: string;
  userAgent?: string;
  aiActionId?: mongoose.Types.ObjectId;
  /** SEC-01 hash chain: per-tenant sequence, previous row's hash, sha256(prevHash + canonicalJSON(row)). Absent on rows written before SEC-01. */
  seq?: number;
  prevHash?: string;
  hash?: string;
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
    agent: { type: Schema.Types.Mixed },
    undoOf: { type: Schema.Types.ObjectId },
    reasonCode: { type: String },
    before: { type: Schema.Types.Mixed },
    after: { type: Schema.Types.Mixed },
    requestId: { type: String },
    ip: { type: String },
    userAgent: { type: String },
    aiActionId: { type: Schema.Types.ObjectId },
    seq: { type: Number },
    prevHash: { type: String },
    hash: { type: String },
  },
  {
    collection: "doc_audits",
    timestamps: { createdAt: true, updatedAt: false },
  },
);

DocumentAuditSchema.index({ tenantId: 1, docType: 1, docId: 1, createdAt: 1 });
DocumentAuditSchema.index({ tenantId: 1, docType: 1, docId: 1, action: 1, createdAt: 1 });
DocumentAuditSchema.index({ tenantId: 1, "agent.agentId": 1, createdAt: -1 }, { partialFilterExpression: { "agent.agentId": { $exists: true } } });
DocumentAuditSchema.index({ tenantId: 1, undoOf: 1 }, { unique: true, partialFilterExpression: { undoOf: { $exists: true } } });

DocumentAuditSchema.index({ tenantId: 1, seq: 1 }, { unique: true, partialFilterExpression: { seq: { $exists: true } } });

/** SEC-01: one head row per tenant (`_id` = tenantId) holding the last seq and hash; moved only by the save hook below. */
const AuditChainHeadSchema = new Schema<{ _id: string; seq: number; hash: string }>(
  { _id: { type: String, required: true }, seq: { type: Number, required: true }, hash: { type: String, required: true } },
  { collection: "audit_chain_heads", versionKey: false },
);
export const AuditChainHead: Model<{ _id: string; seq: number; hash: string }> =
  (mongoose.models.AuditChainHead as Model<{ _id: string; seq: number; hash: string }>) ||
  mongoose.model<{ _id: string; seq: number; hash: string }>("AuditChainHead", AuditChainHeadSchema);

// SEC-01: chain every new row. Inside a transaction a concurrent head move is a write conflict, so the transaction
// retries; without one the conditional update below retries. shortcut: without a transaction, a failed insert after
// the head moved leaves a seq gap the verifier reports; all posting/kernel writers use transactions on a replica set.
DocumentAuditSchema.pre("save", async function () {
  if (!this.isNew || this.hash) return;
  const session = this.$session() ?? null;
  if (!this.createdAt) this.createdAt = new Date();
  for (let attempt = 0; attempt < 20; attempt++) {
    const head = await AuditChainHead.findById(this.tenantId).session(session).lean();
    const seq = (head?.seq ?? 0) + 1;
    this.seq = seq;
    this.prevHash = head?.hash ?? AUDIT_GENESIS;
    this.hash = auditHash(this.prevHash, this.toObject({ depopulate: true, versionKey: false }) as Record<string, unknown>);
    try {
      if (head) {
        const r = await AuditChainHead.updateOne({ _id: this.tenantId, seq: head.seq }, { $set: { seq, hash: this.hash } }, { session });
        if (r.modifiedCount === 1) return;
      } else {
        await AuditChainHead.create([{ _id: this.tenantId, seq, hash: this.hash }], { session });
        return;
      }
    } catch (err) {
      if ((err as { code?: number }).code !== 11000 || session) throw err;
    }
  }
  throw new Error("doc_audits chain head is busy; retry the write.");
});

for (const hook of ["updateOne", "updateMany", "findOneAndUpdate", "deleteOne", "deleteMany", "findOneAndDelete"] as const) {
  DocumentAuditSchema.pre(hook, function () {
    throw new Error(`doc_audits is append-only; ${hook} is not allowed.`);
  });
}

const DocumentAudit: Model<IDocumentAudit> =
  (mongoose.models.DocumentAudit as Model<IDocumentAudit>) ||
  mongoose.model<IDocumentAudit>("DocumentAudit", DocumentAuditSchema);

export default DocumentAudit;

