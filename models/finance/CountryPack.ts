import mongoose, { Schema, Document, Model } from "mongoose";
import {
  COUNTRY_PACK_IDS,
  ACCOUNTING_STANDARDS,
  type CountryPackId,
  type AccountingStandard,
} from "@/lib/country-packs/contract";

export interface ICountryPack extends Document {
  packId: CountryPackId;
  version: number;
  name: string;
  status: "active" | "provision";
  supportedStandards: AccountingStandard[];
  defaultAccountingStandard: AccountingStandard;
  presentation: Record<string, unknown>;
  statementLayouts: Array<Record<string, unknown>>;
  coaTemplateRef: { packId: string; version: number };
  classificationRulesRef: { packId: string; version: number };
  revenueRules: Record<string, unknown>;
  taxEngines: Record<string, unknown>;
  identifiers: Array<{ code: string; label: string }>;
  payroll: Record<string, unknown>;
  eDocuments: string[];
  trade: Record<string, unknown>;
  inventory: Record<string, unknown>;
  privacy: Record<string, unknown>;
  calendar: Array<Record<string, unknown>>;
  printFormats: Record<string, string>;
  nav: Array<Record<string, unknown>>;
  agents: { workflows: string[]; neverAutonomous: string[] };
  fixtures: string[];
  createdAt: Date;
  updatedAt: Date;
}

const CountryPackSchema = new Schema<ICountryPack>(
  {
    packId: { type: String, enum: COUNTRY_PACK_IDS, required: true },
    version: { type: Number, required: true, min: 1 },
    name: { type: String, required: true, trim: true },
    status: { type: String, enum: ["active", "provision"], default: "active" },
    supportedStandards: [{ type: String, enum: ACCOUNTING_STANDARDS, required: true }],
    defaultAccountingStandard: { type: String, enum: ACCOUNTING_STANDARDS, required: true },
    presentation: { type: Schema.Types.Mixed, required: true },
    statementLayouts: { type: [Schema.Types.Mixed], default: [] },
    coaTemplateRef: { type: Schema.Types.Mixed, required: true },
    classificationRulesRef: { type: Schema.Types.Mixed, required: true },
    revenueRules: { type: Schema.Types.Mixed, required: true },
    taxEngines: { type: Schema.Types.Mixed, required: true },
    identifiers: { type: [Schema.Types.Mixed], default: [] },
    payroll: { type: Schema.Types.Mixed, required: true },
    eDocuments: { type: [String], default: [] },
    trade: { type: Schema.Types.Mixed, required: true },
    inventory: { type: Schema.Types.Mixed, required: true },
    privacy: { type: Schema.Types.Mixed, required: true },
    calendar: { type: [Schema.Types.Mixed], default: [] },
    printFormats: { type: Schema.Types.Mixed, default: {} },
    nav: { type: [Schema.Types.Mixed], default: [] },
    agents: { type: Schema.Types.Mixed, default: { workflows: [], neverAutonomous: [] } },
    fixtures: { type: [String], default: [] },
  },
  {
    timestamps: true,
    collection: "country_packs",
  },
);

CountryPackSchema.index({ packId: 1, version: 1 }, { unique: true });

const CountryPack: Model<ICountryPack> =
  (mongoose.models.CountryPack as Model<ICountryPack>) ||
  mongoose.model<ICountryPack>("CountryPack", CountryPackSchema);

export default CountryPack;

