import mongoose, { Model, Schema } from "mongoose";

/**
 * §64.5 `external_ids` (INT-04): a provider object (connection, objectType, externalId) ↔ an Aupulens record
 * (model, recordId), unique on both sides. A provider object created before the connection's `cutoverAt` is
 * linked with `model: "pre_cutover"` and no record: its effect is already in the migrated opening balances
 * (§64.6 Cutover), so it is never posted, but a later refund can still find its payment.
 * shortcut: MigrationIdentityMap is not moved here yet (§64.5 "shared with migration"); do it with §65 MIG-v2.
 */
export interface IExternalId {
  tenantId: string;
  connectionId: mongoose.Types.ObjectId;
  objectType: string;
  externalId: string;
  model: string;
  recordId: mongoose.Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const ExternalIdSchema = new Schema<IExternalId>(
  {
    tenantId: { type: String, required: true },
    connectionId: { type: Schema.Types.ObjectId, ref: "Connection", required: true },
    objectType: { type: String, required: true },
    externalId: { type: String, required: true },
    model: { type: String, required: true },
    recordId: { type: Schema.Types.ObjectId, default: null },
  },
  { timestamps: true, collection: "external_ids" },
);

ExternalIdSchema.index({ tenantId: 1, connectionId: 1, objectType: 1, externalId: 1 }, { unique: true });
ExternalIdSchema.index({ tenantId: 1, model: 1, recordId: 1 }, { unique: true, partialFilterExpression: { recordId: { $type: "objectId" } } });

const ExternalId: Model<IExternalId> = (mongoose.models.ExternalId as Model<IExternalId>) || mongoose.model<IExternalId>("ExternalId", ExternalIdSchema);
export default ExternalId;
