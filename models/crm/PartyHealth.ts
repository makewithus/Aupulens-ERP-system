import mongoose, { Schema, type Document, type Model } from "mongoose";

export interface IHealthDriver {
  key: "overdueAr" | "daysBeyondTerms" | "orderDrop" | "openCases" | "lateDeliveries" | "noContact";
  label: string;
  penalty: number;
  detail: string;
}

export interface IPartyHealth extends Document {
  tenantId: string;
  partyId: mongoose.Types.ObjectId;
  crmAccountId?: mongoose.Types.ObjectId;
  score: number;
  risk: "low" | "medium" | "high" | "critical";
  drivers: IHealthDriver[];
  metrics: {
    billing90dMinor: number;
    overdueArMinor: number;
    overdueArShare: number;
    avgDaysBeyondTerms: number;
    orderDropRatio: number;
    openP1Cases: number;
    openP2Cases: number;
    lateDeliveries: number;
    contactedInLast30d: boolean;
  };
  computedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const PartyHealthSchema = new Schema<IPartyHealth>(
  {
    tenantId: { type: String, required: true, index: true },
    partyId: { type: Schema.Types.ObjectId, ref: "Party", required: true },
    crmAccountId: { type: Schema.Types.ObjectId, ref: "CrmAccount" },
    score: { type: Number, required: true, min: 0, max: 100 },
    risk: { type: String, enum: ["low", "medium", "high", "critical"], required: true },
    drivers: [
      {
        key: { type: String, required: true },
        label: { type: String, required: true },
        penalty: { type: Number, required: true },
        detail: { type: String, required: true },
      },
    ],
    metrics: {
      billing90dMinor: { type: Number, default: 0 },
      overdueArMinor: { type: Number, default: 0 },
      overdueArShare: { type: Number, default: 0 },
      avgDaysBeyondTerms: { type: Number, default: 0 },
      orderDropRatio: { type: Number, default: 0 },
      openP1Cases: { type: Number, default: 0 },
      openP2Cases: { type: Number, default: 0 },
      lateDeliveries: { type: Number, default: 0 },
      contactedInLast30d: { type: Boolean, default: true },
    },
    computedAt: { type: Date, default: Date.now },
  },
  { timestamps: true, collection: "crm_party_health" },
);

PartyHealthSchema.index({ tenantId: 1, partyId: 1 }, { unique: true });
PartyHealthSchema.index({ tenantId: 1, risk: 1, score: 1 });

const PartyHealth: Model<IPartyHealth> =
  (mongoose.models.PartyHealth as Model<IPartyHealth>) ||
  mongoose.model<IPartyHealth>("PartyHealth", PartyHealthSchema);

export default PartyHealth;

