import mongoose, { Schema, Document } from "mongoose";

/**
 * ACC-08 (PRD §66.4): one row per tenant and account role, pointing at the account modules post to.
 * Read and written only through lib/accounting/accountRoles.ts, which checks the account's class.
 */
export interface IAccountRole extends Document {
  tenantId: string;
  role: string;
  accountId: mongoose.Types.ObjectId;
  /** legacy: filled from the tenant's existing chart; seed: filled from the §67.8 starting-chart pack; manual: set by a person. */
  source: "legacy" | "seed" | "manual";
  updatedBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const AccountRoleSchema = new Schema<IAccountRole>(
  {
    tenantId: { type: String, required: true },
    role: { type: String, required: true },
    accountId: { type: Schema.Types.ObjectId, ref: "Account", required: true },
    source: { type: String, enum: ["legacy", "seed", "manual"], required: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true },
);

AccountRoleSchema.index({ tenantId: 1, role: 1 }, { unique: true });

const AccountRole =
  (mongoose.models?.AccountRole as mongoose.Model<IAccountRole>) ||
  mongoose.model<IAccountRole>("AccountRole", AccountRoleSchema);

export default AccountRole;
