import mongoose, { Schema, type Model } from "mongoose";

/**
 * §69.4 / CMP-03 / CMP-16: Per-tenant security configuration (`security_settings`).
 * Defaults keep `mfaPolicy: "optional"` and `supportAccessConsent.granted: false`
 * so existing workspaces work smoothly while support/admin MFA gates enforce opt-ins.
 */
export interface ITenantSecuritySettings {
  _id: mongoose.Types.ObjectId;
  tenantId: string;
  mfaPolicy: "optional" | "admins_approvers" | "all";
  sessionMinutes: number;
  ipAllowList: string[];
  supportAccessConsent: {
    granted: boolean;
    grantedBy?: string;
    grantedAt?: Date;
    until?: Date;
    reason?: string;
  };
  auditRetentionDays: number;
  booksRetentionYears: number;
  dataResidency: "IN" | "US";
  updatedBy?: string;
  createdAt: Date;
  updatedAt: Date;
}

const TenantSecuritySettingsSchema = new Schema<ITenantSecuritySettings>(
  {
    tenantId: { type: String, required: true, unique: true, index: true },
    mfaPolicy: {
      type: String,
      enum: ["optional", "admins_approvers", "all"],
      default: "optional",
    },
    sessionMinutes: { type: Number, default: 480, min: 15, max: 1440 },
    ipAllowList: { type: [String], default: [] },
    supportAccessConsent: {
      granted: { type: Boolean, default: false },
      grantedBy: { type: String },
      grantedAt: { type: Date },
      until: { type: Date },
      reason: { type: String, trim: true },
    },
    auditRetentionDays: { type: Number, default: 180, min: 180, max: 3650 },
    booksRetentionYears: { type: Number, default: 8, min: 7, max: 20 },
    dataResidency: { type: String, enum: ["IN", "US"], default: "IN" },
    updatedBy: { type: String },
  },
  { collection: "security_settings", timestamps: true },
);

const TenantSecuritySettings: Model<ITenantSecuritySettings> =
  (mongoose.models.TenantSecuritySettings as Model<ITenantSecuritySettings>) ||
  mongoose.model<ITenantSecuritySettings>("TenantSecuritySettings", TenantSecuritySettingsSchema);

export default TenantSecuritySettings;

