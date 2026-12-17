import mongoose, { Schema, Document } from "mongoose";
import { USER_ROLE_OPTIONS, type UserRoleValue } from "@/lib/admin/roleModules";
import {
  ENTITY_STATUS,
  ENTITY_STATUS_VALUES,
  type EntityStatus,
} from "@/lib/constants/statuses";

export interface IUser extends Document {
  tenantId: string; // NEW: Unique identifier for the organization
  name: string;
  email: string;
  phone: string;
  password: string;
  role:
    | "admin"
    | "finance"
    | "accountant"
    | "auditor"
    | "hr"
    | "sales"
    | "inventory"
    | "project"
    | "manufacturing"
    | "crm"
    | "master-admin"
    | "user";
  /** Selected organization role; role retains the module used by access checks. */
  userRole?: UserRoleValue;
  department?: string;
  employeeId?: string;
  designation?: string;
  profilePic?: string;
  dateOfJoining?: Date;
  status: EntityStatus;
  // Reserved for a future granular per-user permission system. Currently
  // unused: no UI writes to it, no authorization check reads it, and no
  // existing user in production has a non-empty value here. The real
  // enforcement model today is role-based (middleware.ts route gating,
  // lib/crm/rbac.ts's requireRole for CRM writes) — do not treat this field
  // as live until it is actually wired into an authorization check.
  permissions?: string[];
  createdAt: Date;
  updatedAt: Date;
  createdBy?: mongoose.Types.ObjectId;
  tempToken?: string;
  tempTokenExpiry?: Date;
  // Self-service password reset (distinct from tempToken, which is the
  // short-lived post-signup auto-login token) — stores a SHA-256 hash of
  // the emailed token, never the token itself.
  passwordResetTokenHash?: string;
  passwordResetTokenExpiry?: Date;
  // §69 CMP-03: per-user lockout & authenticator TOTP state
  failedLoginCount?: number;
  lockedUntil?: Date | null;
  mfaEnabled?: boolean;
  mfaSecretEncrypted?: string;
  mfaBackupCodeHashes?: string[];
  mfaVerifiedAt?: Date;
  lastMfaStep?: number;
}

const UserSchema: Schema<IUser> = new Schema(
  {
    tenantId: { type: String, required: true, index: true }, // NEW: Index for performance
    name: { type: String, required: true, trim: true },
    email: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    phone: { type: String, required: true, trim: true },
    password: { type: String, required: true, minlength: 6 },
    role: {
      type: String,
      enum: [
        "admin",
        "finance",
        "accountant",
        "auditor",
        "hr",
        "sales",
        "inventory",
        "project",
        "manufacturing",
        "crm",
        "master-admin",
        "user",
      ],
      default: "user",
      required: true,
    },
    userRole: { type: String, enum: USER_ROLE_OPTIONS.map((option) => option.value) },
    department: { type: String, trim: true },
    employeeId: { type: String, trim: true },
    designation: { type: String, trim: true },
    profilePic: { type: String },
    dateOfJoining: { type: Date, default: Date.now },
    status: {
      type: String,
      enum: ENTITY_STATUS_VALUES,
      default: ENTITY_STATUS.ACTIVE,
      required: true,
    },
    permissions: { type: [String], default: [] },
    createdBy: { type: Schema.Types.ObjectId, ref: "User" },
    tempToken: { type: String },
    tempTokenExpiry: { type: Date },
    passwordResetTokenHash: { type: String },
    passwordResetTokenExpiry: { type: Date },
    failedLoginCount: { type: Number, default: 0 },
    lockedUntil: { type: Date, default: null },
    mfaEnabled: { type: Boolean, default: false },
    mfaSecretEncrypted: { type: String },
    mfaBackupCodeHashes: { type: [String], default: [] },
    mfaVerifiedAt: { type: Date },
    lastMfaStep: { type: Number },
  },
  { timestamps: true }
);

UserSchema.index({ tenantId: 1, email: 1 }, { unique: true });
// auth.ts's authorize() looks up by email ALONE for two logins the
// {tenantId, email} compound index above can't serve (Mongo can only use a
// compound index's leading field(s) — a query with no tenantId filter can't
// use it at all): the master-admin portal (`{email, role: "master-admin"}`)
// and the "landed on the root/default domain without a subdomain" fallback
// (`{email}`, whichever tenant the account actually belongs to). Both were
// unindexed collection scans on every such login attempt.
UserSchema.index({ email: 1 });
UserSchema.index(
  { tenantId: 1, employeeId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      employeeId: { $exists: true, $type: "string" },
    },
  },
);
UserSchema.index({ tenantId: 1, createdAt: -1 });
UserSchema.index({ tenantId: 1, role: 1, createdAt: -1 });
UserSchema.index({ tenantId: 1, status: 1, createdAt: -1 });

// Export the model with proper handling for Next.js hot reload
const User =
  (mongoose.models?.User as mongoose.Model<IUser>) ||
  mongoose.model<IUser>("User", UserSchema);

export default User;
