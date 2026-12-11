import mongoose, { Model, Schema } from "mongoose";

/**
 * §65.8 migration v2 collections (MIG-03, D25). The old `/api/migration/{jobs,batches}` models stay untouched
 * until MIG-13. Identity links for committed records go to `external_ids` (models/shared/ExternalId), not
 * MigrationIdentityMap.
 */

export const MIGRATION_PROJECT_STATUSES = [
  "draft",
  "staging",
  "validated",
  "dry_run_passed",
  "approved",
  "committing",
  "committed",
  "signed_off",
  "rolled_back",
] as const;
export type MigrationProjectStatus = (typeof MIGRATION_PROJECT_STATUSES)[number];
export const MIGRATION_SOURCE_SYSTEMS = ["tally", "zoho_books", "quickbooks_online", "excel_csv", "aupulens"] as const;
export const MIGRATION_MAP_KINDS = ["column", "account", "party", "item", "tax"] as const;

export interface IMigrationProject {
  tenantId: string;
  entityId: string;
  name: string;
  sourceSystem: (typeof MIGRATION_SOURCE_SYSTEMS)[number];
  strategy: string;
  cutoverDate: Date | null;
  window: { from: Date | null; to: Date | null };
  status: MigrationProjectStatus;
  statusHistory: Array<{ from: string; to: string; by: string; at: Date }>;
  owner: string;
  signOff: { by: string | null; at: Date | null };
  /** The last validation run (MIG-07): counts and project-level issues (files, totals). */
  validation: { at: Date | null; blockers: number; warnings: number; issues: StagingIssue[] };
  /** MIG-10 rollback: the form used and, for a reversal rollback, each checkpoint a person confirmed. */
  rollback: { mode: "delete" | "reverse" | null; steps: Array<{ step: string; by: string; at: Date; result: Record<string, unknown> }> };
  createdAt: Date;
  updatedAt: Date;
}

const MigrationProjectSchema = new Schema<IMigrationProject>(
  {
    tenantId: { type: String, required: true },
    entityId: { type: String, default: "" },
    name: { type: String, required: true, trim: true },
    sourceSystem: { type: String, enum: MIGRATION_SOURCE_SYSTEMS, required: true },
    strategy: { type: String, default: "opening_balance" },
    cutoverDate: { type: Date, default: null },
    window: { from: { type: Date, default: null }, to: { type: Date, default: null } },
    status: { type: String, enum: MIGRATION_PROJECT_STATUSES, default: "draft" },
    statusHistory: [{ _id: false, from: String, to: String, by: String, at: Date }],
    owner: { type: String, required: true },
    signOff: { by: { type: String, default: null }, at: { type: Date, default: null } },
    validation: {
      at: { type: Date, default: null },
      blockers: { type: Number, default: 0 },
      warnings: { type: Number, default: 0 },
      issues: { type: [Schema.Types.Mixed], default: [] },
    },
    rollback: {
      mode: { type: String, enum: ["delete", "reverse", null], default: null },
      steps: [{ _id: false, step: String, by: String, at: Date, result: Schema.Types.Mixed }],
    },
  },
  { timestamps: true, collection: "migration_projects" },
);
MigrationProjectSchema.index({ tenantId: 1, entityId: 1, name: 1 }, { unique: true });

export interface IMigrationFile {
  tenantId: string;
  projectId: mongoose.Types.ObjectId;
  name: string;
  storage: "azure_blob" | "gridfs";
  ref: string;
  sha256: string;
  size: number;
  encoding: "utf-8" | "utf-16le" | "utf-16be";
  detectedSource: "tally_xml" | "csv" | "xlsx" | "xls" | "aupulens_export";
  entityType: string | null;
  /** Declared date format of a template file (MIG-06); dates are never guessed per row. */
  dateFormat: string | null;
  uploadedBy: string;
  /** The only mutable part: the staging run of this file. */
  stage: {
    /** `queued`: uploaded straight to Blob (MIG-12), staged by the migration worker. */
    status: "queued" | "pending" | "staging" | "staged" | "failed";
    rows: number;
    withIssues: number;
    error: string | null;
    finishedAt: Date | null;
    /** Header to template key, as applied in the last staging run of a template file (MIG-06). */
    columns?: Array<{ header: string; key: string | null; via: "saved" | "header" | null }>;
  };
  createdAt: Date;
}

const MigrationFileSchema = new Schema<IMigrationFile>(
  {
    tenantId: { type: String, required: true, immutable: true },
    projectId: { type: Schema.Types.ObjectId, ref: "MigrationProject", required: true, immutable: true },
    name: { type: String, required: true, immutable: true },
    storage: { type: String, enum: ["azure_blob", "gridfs"], required: true, immutable: true },
    ref: { type: String, required: true, immutable: true },
    sha256: { type: String, required: true, immutable: true },
    size: { type: Number, required: true, immutable: true },
    encoding: { type: String, enum: ["utf-8", "utf-16le", "utf-16be"], required: true, immutable: true },
    detectedSource: { type: String, enum: ["tally_xml", "csv", "xlsx", "xls", "aupulens_export"], required: true, immutable: true },
    entityType: { type: String, default: null, immutable: true },
    dateFormat: { type: String, default: null, immutable: true },
    uploadedBy: { type: String, required: true, immutable: true },
    stage: {
      status: { type: String, enum: ["queued", "pending", "staging", "staged", "failed"], default: "pending" },
      rows: { type: Number, default: 0 },
      withIssues: { type: Number, default: 0 },
      error: { type: String, default: null },
      finishedAt: { type: Date, default: null },
      columns: { type: [{ _id: false, header: String, key: String, via: String }], default: undefined },
    },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: "migration_files" },
);
MigrationFileSchema.index({ tenantId: 1, projectId: 1, createdAt: -1 });

export interface StagingIssue {
  code: string;
  message: string;
  path?: string;
  /** §65.5 rule id (MIG-07), e.g. MIG-ACC-UNBALANCED. */
  ruleId?: string;
  severity?: "block" | "warn";
  fixProposal?: { field?: string; value?: unknown; note: string };
}

export interface IMigrationStaging {
  tenantId: string;
  projectId: mongoose.Types.ObjectId;
  entityType: string;
  sourceKey: string;
  fields: Record<string, unknown>;
  raw: unknown;
  lineage: { fileId: mongoose.Types.ObjectId; sheet?: string; row?: number; xpath?: string };
  issues: StagingIssue[];
  status: "staged" | "issues";
}

// One document per source row or voucher; no row cap (replaces rows on the job document, M-14).
const MigrationStagingSchema = new Schema<IMigrationStaging>(
  {
    tenantId: { type: String, required: true },
    projectId: { type: Schema.Types.ObjectId, ref: "MigrationProject", required: true },
    entityType: { type: String, required: true },
    sourceKey: { type: String, required: true },
    fields: { type: Schema.Types.Mixed, default: {} },
    raw: { type: Schema.Types.Mixed, default: null },
    lineage: {
      fileId: { type: Schema.Types.ObjectId, ref: "MigrationFile", required: true },
      sheet: String,
      row: Number,
      xpath: String,
    },
    issues: [{ _id: false, code: String, message: String, path: String, ruleId: String, severity: { type: String, enum: ["block", "warn"] }, fixProposal: Schema.Types.Mixed }],
    status: { type: String, enum: ["staged", "issues"], default: "staged" },
  },
  { timestamps: true, collection: "migration_staging", minimize: false },
);
MigrationStagingSchema.index({ tenantId: 1, projectId: 1, entityType: 1, sourceKey: 1 }, { unique: true });

export interface IMigrationMap {
  tenantId: string;
  projectId: mongoose.Types.ObjectId;
  kind: (typeof MIGRATION_MAP_KINDS)[number];
  version: number;
  template: boolean;
  entries: unknown[];
  createdBy: string;
  createdAt: Date;
}

const MigrationMapSchema = new Schema<IMigrationMap>(
  {
    tenantId: { type: String, required: true },
    projectId: { type: Schema.Types.ObjectId, ref: "MigrationProject", required: true },
    kind: { type: String, enum: MIGRATION_MAP_KINDS, required: true },
    version: { type: Number, required: true, min: 1 },
    template: { type: Boolean, default: false },
    entries: { type: [Schema.Types.Mixed], default: [] },
    createdBy: { type: String, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: "migration_maps" },
);
MigrationMapSchema.index({ tenantId: 1, projectId: 1, kind: 1, version: 1 }, { unique: true });

export interface IMigrationRun {
  tenantId: string;
  projectId: mongoose.Types.ObjectId;
  kind: "dry_run" | "commit";
  status: "queued" | "running" | "passed" | "failed" | "error";
  /** Per-project sandbox database of a dry run (§65.5), on the same cluster. */
  sandboxDb: string | null;
  startedBy: string;
  startedAt: Date | null;
  finishedAt: Date | null;
  created: Record<string, number>;
  summary: { checks: number; differences: number; blockers: string[] } | null;
  error: string | null;
  /** MIG-10: the worker slice holding the run until then (null = free), its last beat and the records keyed so far. */
  leaseUntil: Date | null;
  heartbeatAt: Date | null;
  progress: { done: number } | null;
  createdAt: Date;
}

// §65.8 migration_runs: one active (queued or running) run per project.
const MigrationRunSchema = new Schema<IMigrationRun>(
  {
    tenantId: { type: String, required: true },
    projectId: { type: Schema.Types.ObjectId, ref: "MigrationProject", required: true },
    kind: { type: String, enum: ["dry_run", "commit"], required: true },
    status: { type: String, enum: ["queued", "running", "passed", "failed", "error"], default: "queued" },
    sandboxDb: { type: String, default: null },
    startedBy: { type: String, required: true },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    created: { type: Schema.Types.Mixed, default: {} },
    summary: { type: Schema.Types.Mixed, default: null },
    error: { type: String, default: null },
    leaseUntil: { type: Date, default: null },
    heartbeatAt: { type: Date, default: null },
    progress: { type: Schema.Types.Mixed, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: "migration_runs", minimize: false },
);
MigrationRunSchema.index({ tenantId: 1, projectId: 1 }, { unique: true, partialFilterExpression: { status: { $in: ["queued", "running"] } } });
MigrationRunSchema.index({ tenantId: 1, projectId: 1, createdAt: -1 });

export interface IMigrationRecon {
  tenantId: string;
  projectId: mongoose.Types.ObjectId;
  runId: mongoose.Types.ObjectId;
  check: "tb" | "ar" | "ap" | "stock" | "gst" | "counts" | "suspense" | "opening";
  key: string;
  label: string;
  sourceMinor: number;
  aupulensMinor: number;
  differenceMinor: number;
  contributing: string[];
  note: string | null;
}

// §65.8 migration_recon: per account and per check, source vs Aupulens (the sandbox), with contributing rows.
const MigrationReconSchema = new Schema<IMigrationRecon>(
  {
    tenantId: { type: String, required: true },
    projectId: { type: Schema.Types.ObjectId, ref: "MigrationProject", required: true },
    runId: { type: Schema.Types.ObjectId, ref: "MigrationRun", required: true },
    check: { type: String, required: true },
    key: { type: String, required: true },
    label: { type: String, default: "" },
    sourceMinor: { type: Number, default: 0 },
    aupulensMinor: { type: Number, default: 0 },
    differenceMinor: { type: Number, default: 0 },
    contributing: { type: [String], default: [] },
    note: { type: String, default: null },
  },
  { collection: "migration_recon" },
);
MigrationReconSchema.index({ tenantId: 1, runId: 1, check: 1, key: 1 }, { unique: true });

const model = <T>(name: string, schema: Schema<T>): Model<T> => (mongoose.models[name] as Model<T>) || mongoose.model<T>(name, schema);
export const MigrationProject = model("MigrationProject", MigrationProjectSchema);
export const MigrationFile = model("MigrationFile", MigrationFileSchema);
export const MigrationStaging = model("MigrationStaging", MigrationStagingSchema);
export const MigrationMap = model("MigrationMap", MigrationMapSchema);
export const MigrationRun = model("MigrationRun", MigrationRunSchema);
export const MigrationRecon = model("MigrationRecon", MigrationReconSchema);
