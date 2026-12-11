import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * PLT-01 (CM03 pp. 4-5, P1): Relationship-specific roles attached to a canonical `Party`.
 */

export const PARTY_ROLES = ["customer", "vendor", "employee", "lead", "carrier", "bank", "contractor"] as const;
export type PartyRoleKind = (typeof PARTY_ROLES)[number];

export const PARTY_ROLE_STATUSES = ["active", "blocked", "prospect"] as const;
export type PartyRoleStatus = (typeof PARTY_ROLE_STATUSES)[number];

export interface IPartyRole extends Document {
  tenantId: string;
  partyId: mongoose.Types.ObjectId;
  role: PartyRoleKind;
  status: PartyRoleStatus;
  terms?: {
    paymentTermId?: mongoose.Types.ObjectId;
    creditLimitMinor?: number;
    currency: string;
    priceListId?: mongoose.Types.ObjectId;
  };
  tax?: {
    tdsSection?: string;
    tdsRate?: number;
    lowerDeductionCert?: {
      no: string;
      rate: number;
      validTo: Date;
    };
    tcs?: boolean;
  };
  accounts?: {
    receivable?: mongoose.Types.ObjectId;
    payable?: mongoose.Types.ObjectId;
    advance?: mongoose.Types.ObjectId;
  };
  scores?: {
    credit?: number;
    churn?: number;
    supplierOtif?: number;
    updatedAt?: Date;
  };
  source?: {
    module: string;
    legacyId?: string;
  };
  createdAt: Date;
  updatedAt: Date;
}

const PartyRoleSchema = new Schema<IPartyRole>(
  {
    tenantId: { type: String, required: true },
    partyId: { type: Schema.Types.ObjectId, ref: "Party", required: true },
    role: { type: String, enum: PARTY_ROLES, required: true },
    status: { type: String, enum: PARTY_ROLE_STATUSES, default: "active" },
    terms: {
      paymentTermId: { type: Schema.Types.ObjectId },
      creditLimitMinor: { type: Number },
      currency: { type: String, default: "INR" },
      priceListId: { type: Schema.Types.ObjectId },
    },
    tax: {
      tdsSection: { type: String },
      tdsRate: { type: Number },
      lowerDeductionCert: {
        no: { type: String },
        rate: { type: Number },
        validTo: { type: Date },
      },
      tcs: { type: Boolean },
    },
    accounts: {
      receivable: { type: Schema.Types.ObjectId, ref: "Account" },
      payable: { type: Schema.Types.ObjectId, ref: "Account" },
      advance: { type: Schema.Types.ObjectId, ref: "Account" },
    },
    scores: {
      credit: { type: Number },
      churn: { type: Number },
      supplierOtif: { type: Number },
      updatedAt: { type: Date },
    },
    source: {
      module: { type: String },
      legacyId: { type: String },
    },
  },
  { collection: "party_roles", timestamps: true },
);

PartyRoleSchema.index({ tenantId: 1, partyId: 1, role: 1 }, { unique: true });
PartyRoleSchema.index({ tenantId: 1, role: 1, status: 1 });

const PartyRole: Model<IPartyRole> =
  (mongoose.models.PartyRole as Model<IPartyRole>) ||
  mongoose.model<IPartyRole>("PartyRole", PartyRoleSchema);

export default PartyRole;

