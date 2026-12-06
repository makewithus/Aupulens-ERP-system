import mongoose, { Schema, Document, Model } from "mongoose";

/**
 * Edit log for the books (Companies (Accounts) Rules audit trail; SOC1 change evidence): one record per
 * create, update, post, reverse or delete of an account or journal. Append-only: application code may only
 * insert. Written through lib/accounting/audit.ts, inside the same transaction as the change when there is one.
 */
export interface IAccountingAuditLog extends Document {
  tenantId: string;
  entityType: "Account" | "AccountType" | "JournalEntry";
  entityId: string;
  action: "created" | "updated" | "posted" | "reversed" | "deleted";
  actorId?: string;
  /** user: a person in the app; agent: an AI tool or command; rule: a module posting (sales, payroll...); system: no actor. */
  source: "user" | "agent" | "rule" | "system";
  before?: unknown;
  after?: unknown;
  requestId?: string;
  createdAt: Date;
}

const AccountingAuditLogSchema = new Schema<IAccountingAuditLog>(
  {
    tenantId: { type: String, required: true },
    entityType: { type: String, required: true, enum: ["Account", "AccountType", "JournalEntry"] },
    entityId: { type: String, required: true },
    action: { type: String, required: true, enum: ["created", "updated", "posted", "reversed", "deleted"] },
    actorId: { type: String },
    source: { type: String, required: true, enum: ["user", "agent", "rule", "system"] },
    before: { type: Schema.Types.Mixed },
    after: { type: Schema.Types.Mixed },
    requestId: { type: String },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

AccountingAuditLogSchema.index({ tenantId: 1, entityType: 1, entityId: 1, createdAt: 1 });
AccountingAuditLogSchema.index({ tenantId: 1, createdAt: -1 });

const immutable = (next: (err?: Error) => void) => next(new Error("AccountingAuditLog records are append-only."));
for (const op of ["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace", "deleteOne", "deleteMany", "findOneAndDelete"] as const) {
  // document: true also covers doc.deleteOne() / doc.updateOne() on a loaded record.
  AccountingAuditLogSchema.pre(op, { document: true, query: true } as any, immutable);
}
// Re-saving a loaded record is an update too.
AccountingAuditLogSchema.pre("save", function (next) {
  next(this.isNew ? undefined : new Error("AccountingAuditLog records are append-only."));
});

const AccountingAuditLog: Model<IAccountingAuditLog> =
  (mongoose.models.AccountingAuditLog as Model<IAccountingAuditLog>) ||
  mongoose.model<IAccountingAuditLog>("AccountingAuditLog", AccountingAuditLogSchema);

export default AccountingAuditLog;
