import mongoose, { Model, Schema } from "mongoose";

/**
 * Export jobs (§65.9, EXP-01/02, D30). One row per requested package: queued → running → done | failed. The payload
 * is encrypted (lib/crypto AES-256-GCM) in Azure Blob (`EXPORT_BLOB_SAS_URL`) or GridFS (`export_blobs`) and is
 * downloadable for 24 hours through a signed token. `leaseUntil` lets the scheduler re-run a job whose runner died.
 */
export const EXPORT_KINDS = ["full_tenant", "accounting_pack", "tally_pack", "quickbooks_pack"] as const;
export type ExportKind = (typeof EXPORT_KINDS)[number];
export const EXPORT_STATUSES = ["queued", "running", "done", "failed"] as const;

export interface IExportJob {
  tenantId: string;
  kind: ExportKind;
  status: (typeof EXPORT_STATUSES)[number];
  requestedBy: mongoose.Types.ObjectId;
  leaseUntil: Date | null;
  attempts: number;
  /** Where the encrypted payload is: `blob:<name>` or `gridfs:<id>`. */
  storage: "azure_blob" | "gridfs" | null;
  ref: string | null;
  fileName: string | null;
  size: number;
  /** SHA-256 of the plain (decrypted) payload. */
  sha256: string | null;
  /** Record counts per file (the manifest's counts). */
  counts: Record<string, number>;
  expiresAt: Date | null;
  error: string | null;
  finishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const ExportJobSchema = new Schema<IExportJob>(
  {
    tenantId: { type: String, required: true },
    kind: { type: String, enum: EXPORT_KINDS, required: true },
    status: { type: String, enum: EXPORT_STATUSES, default: "queued" },
    requestedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    leaseUntil: { type: Date, default: null },
    attempts: { type: Number, default: 0 },
    storage: { type: String, enum: ["azure_blob", "gridfs", null], default: null },
    ref: { type: String, default: null },
    fileName: { type: String, default: null },
    size: { type: Number, default: 0 },
    sha256: { type: String, default: null },
    counts: { type: Schema.Types.Mixed, default: {} },
    expiresAt: { type: Date, default: null },
    error: { type: String, default: null },
    finishedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: "export_jobs" },
);

ExportJobSchema.index({ tenantId: 1, createdAt: -1 });
ExportJobSchema.index({ status: 1, leaseUntil: 1 });

export const ExportJob: Model<IExportJob> = mongoose.models.ExportJob || mongoose.model<IExportJob>("ExportJob", ExportJobSchema);
export default ExportJob;
