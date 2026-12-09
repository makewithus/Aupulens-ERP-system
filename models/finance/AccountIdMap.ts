import mongoose, { Schema, Document, Model } from "mongoose";

/**
 * ACC-07 apply (Finance Tech Guide M1 "account_id_map"): every account the apply touched maps to exactly one account.
 * `merge` / `suspense` rows point a retired account at its survivor; `classify` / `keep` rows map an account to itself.
 * `targetCode` is the §67 code proposed for it (renumbering is a later step; codes are unchanged by this apply).
 */
export interface IAccountIdMap extends Document {
  tenantId: string;
  oldAccountId: mongoose.Types.ObjectId;
  newAccountId: mongoose.Types.ObjectId;
  action: "keep" | "classify" | "merge" | "suspense" | "review";
  oldCode?: string | null;
  oldName?: string | null;
  oldClass?: string | null;
  newClass?: string | null;
  targetCode?: string | null;
  via?: string | null;
  appliedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const AccountIdMapSchema = new Schema<IAccountIdMap>(
  {
    tenantId: { type: String, required: true },
    oldAccountId: { type: Schema.Types.ObjectId, required: true },
    newAccountId: { type: Schema.Types.ObjectId, required: true },
    action: { type: String, enum: ["keep", "classify", "merge", "suspense", "review"], required: true },
    oldCode: { type: String },
    oldName: { type: String },
    oldClass: { type: String },
    newClass: { type: String },
    targetCode: { type: String },
    via: { type: String },
    appliedAt: { type: Date },
  },
  { timestamps: true, collection: "account_id_map" },
);

AccountIdMapSchema.index({ tenantId: 1, oldAccountId: 1 }, { unique: true });

const AccountIdMap: Model<IAccountIdMap> =
  (mongoose.models.AccountIdMap as Model<IAccountIdMap>) || mongoose.model<IAccountIdMap>("AccountIdMap", AccountIdMapSchema);

export default AccountIdMap;
