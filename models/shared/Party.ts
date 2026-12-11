import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * PLT-01 (CM03 p. 4, P1): Unified canonical Party master per legal person or company.
 * Roles (customer, vendor, employee, lead, carrier, bank, contractor) live in `party_roles`.
 * Plaintext PAN is never persisted directly: encrypted PAN (`panEncrypted`) + masked PAN (`panMasked`)
 * + HMAC/SHA hash (`panHash`) support O(1) exact PAN dedupe without leaking raw PAN strings.
 */

export interface IPartyGstin {
  gstin: string;
  stateCode: string;
  status: "active" | "cancelled";
  verifiedAt?: Date;
}

export interface IPartyAddress {
  label?: string;
  type: "billing" | "shipping" | "registered" | "other";
  street?: string;
  street2?: string;
  city?: string;
  stateCode?: string;
  stateName?: string;
  zip?: string;
  country?: string;
  isPrimary?: boolean;
}

export interface IPartyContact {
  name?: string;
  email?: string;
  phone?: string;
  mobile?: string;
  designation?: string;
  isPrimary?: boolean;
}

export interface IParty extends Document {
  tenantId: string;
  kind: "company" | "individual";
  legalName: string;
  displayName: string;
  nameNorm: string;
  gstins: IPartyGstin[];
  panEncrypted?: string;
  panHash?: string;
  panMasked?: string;
  msme?: {
    udyam: string;
    category: "micro" | "small" | "medium";
  };
  emailPrimary?: string;
  phonePrimary?: string;
  addresses: IPartyAddress[];
  contacts: IPartyContact[];
  parentPartyId?: mongoose.Types.ObjectId;
  tags: string[];
  ownerUserId?: mongoose.Types.ObjectId;
  mergedInto?: mongoose.Types.ObjectId;
  source: {
    module: string;
    legacyId?: string;
  };
  legacyRefs: {
    customerIds: string[];
    vendorIds: string[];
    crmAccountIds: string[];
    employeeIds: string[];
  };
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

const PartyGstinSubSchema = new Schema(
  {
    gstin: { type: String, required: true, trim: true, uppercase: true },
    stateCode: { type: String, required: true, trim: true },
    status: { type: String, enum: ["active", "cancelled"], default: "active" },
    verifiedAt: { type: Date },
  },
  { _id: false },
);

const PartyAddressSubSchema = new Schema(
  {
    label: { type: String },
    type: { type: String, enum: ["billing", "shipping", "registered", "other"], default: "billing" },
    street: { type: String },
    street2: { type: String },
    city: { type: String },
    stateCode: { type: String },
    stateName: { type: String },
    zip: { type: String },
    country: { type: String, default: "IN" },
    isPrimary: { type: Boolean, default: false },
  },
  { _id: false },
);

const PartyContactSubSchema = new Schema(
  {
    name: { type: String },
    email: { type: String, trim: true, lowercase: true },
    phone: { type: String, trim: true },
    mobile: { type: String, trim: true },
    designation: { type: String },
    isPrimary: { type: Boolean, default: false },
  },
  { _id: false },
);

const PartySchema = new Schema<IParty>(
  {
    tenantId: { type: String, required: true, index: true },
    kind: { type: String, enum: ["company", "individual"], default: "company" },
    legalName: { type: String, required: true, trim: true },
    displayName: { type: String, required: true, trim: true },
    nameNorm: { type: String, required: true, index: true },
    gstins: { type: [PartyGstinSubSchema], default: [] },
    panEncrypted: { type: String },
    panHash: { type: String },
    panMasked: { type: String },
    msme: {
      type: new Schema(
        {
          udyam: { type: String, required: true, trim: true, uppercase: true },
          category: { type: String, enum: ["micro", "small", "medium"], required: true },
        },
        { _id: false },
      ),
      required: false,
    },
    emailPrimary: { type: String, trim: true, lowercase: true },
    phonePrimary: { type: String, trim: true },
    addresses: { type: [PartyAddressSubSchema], default: [] },
    contacts: { type: [PartyContactSubSchema], default: [] },
    parentPartyId: { type: Schema.Types.ObjectId, ref: "Party" },
    tags: { type: [String], default: [] },
    ownerUserId: { type: Schema.Types.ObjectId, ref: "User" },
    mergedInto: { type: Schema.Types.ObjectId, ref: "Party" },
    source: {
      module: { type: String, required: true, default: "masters" },
      legacyId: { type: String },
    },
    legacyRefs: {
      customerIds: { type: [String], default: [] },
      vendorIds: { type: [String], default: [] },
      crmAccountIds: { type: [String], default: [] },
      employeeIds: { type: [String], default: [] },
    },
    version: { type: Number, default: 1 },
  },
  { collection: "parties", timestamps: true },
);

PartySchema.index(
  { tenantId: 1, "gstins.gstin": 1 },
  { unique: true, partialFilterExpression: { "gstins.gstin": { $exists: true, $type: "string" } } },
);
PartySchema.index(
  { tenantId: 1, panHash: 1 },
  { unique: true, partialFilterExpression: { panHash: { $exists: true, $type: "string" } } },
);
PartySchema.index({ tenantId: 1, nameNorm: "text" });
PartySchema.index({ tenantId: 1, mergedInto: 1, nameNorm: 1 });

const Party: Model<IParty> =
  (mongoose.models.Party as Model<IParty>) || mongoose.model<IParty>("Party", PartySchema);

export default Party;

