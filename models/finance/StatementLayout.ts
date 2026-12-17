import mongoose, { Schema, type Model } from "mongoose";

export interface ILayoutLine {
  id: string;
  label: string;
  group?: string;
  accountIds?: string[];
  accountClasses?: string[];
  formula?: string;
  dimensionKey?: string;
  reason?: string;
  locked?: boolean;
  collapsed?: boolean;
  amountMinor?: number;
}

export interface IStatementLayout {
  _id: mongoose.Types.ObjectId;
  tenantId: string;
  statementType: "pl" | "bs" | "cf";
  view: "management";
  source: "ai" | "user" | "pack";
  version: number;
  profileHash: string;
  entityId?: string;
  statProfitMinor: number;
  mgmtProfitMinor: number;
  lines: ILayoutLine[];
  updatedBy?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface ILayoutVersion {
  _id: mongoose.Types.ObjectId;
  tenantId: string;
  layoutId: mongoose.Types.ObjectId;
  version: number;
  source: "ai" | "user" | "pack";
  summary: string;
  lines: ILayoutLine[];
  createdBy?: string;
  createdAt: Date;
}

const LayoutLineSchema = new Schema<ILayoutLine>(
  {
    id: { type: String, required: true },
    label: { type: String, required: true },
    group: { type: String },
    accountIds: { type: [String], default: undefined },
    accountClasses: { type: [String], default: undefined },
    formula: { type: String },
    dimensionKey: { type: String },
    reason: { type: String },
    locked: { type: Boolean, default: false },
    collapsed: { type: Boolean, default: false },
    amountMinor: { type: Number },
  },
  { _id: false },
);

const StatementLayoutSchema = new Schema<IStatementLayout>(
  {
    tenantId: { type: String, required: true, index: true },
    statementType: { type: String, enum: ["pl", "bs", "cf"], default: "pl" },
    view: { type: String, enum: ["management"], default: "management" },
    source: { type: String, enum: ["ai", "user", "pack"], default: "ai" },
    version: { type: Number, default: 1, required: true },
    profileHash: { type: String, required: true },
    entityId: { type: String },
    statProfitMinor: { type: Number, default: 0 },
    mgmtProfitMinor: { type: Number, default: 0 },
    lines: { type: [LayoutLineSchema], default: [] },
    updatedBy: { type: String },
  },
  { collection: "statement_layouts", timestamps: true },
);

StatementLayoutSchema.index({ tenantId: 1, statementType: 1, view: 1 }, { unique: true });

const LayoutVersionSchema = new Schema<ILayoutVersion>(
  {
    tenantId: { type: String, required: true, index: true },
    layoutId: { type: Schema.Types.ObjectId, ref: "StatementLayout", required: true },
    version: { type: Number, required: true },
    source: { type: String, enum: ["ai", "user", "pack"], default: "ai" },
    summary: { type: String, required: true },
    lines: { type: [LayoutLineSchema], default: [] },
    createdBy: { type: String },
  },
  { collection: "layout_versions", timestamps: { createdAt: true, updatedAt: false } },
);

LayoutVersionSchema.index({ tenantId: 1, layoutId: 1, version: -1 });

export const StatementLayout: Model<IStatementLayout> =
  (mongoose.models.StatementLayout as Model<IStatementLayout>) ||
  mongoose.model<IStatementLayout>("StatementLayout", StatementLayoutSchema);

export const LayoutVersion: Model<ILayoutVersion> =
  (mongoose.models.LayoutVersion as Model<ILayoutVersion>) ||
  mongoose.model<ILayoutVersion>("LayoutVersion", LayoutVersionSchema);

