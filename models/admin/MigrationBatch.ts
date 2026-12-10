import mongoose, { Model, Schema, Document } from "mongoose";
import { DATE_FORMATS, type DateFormat } from "@/lib/parse/date";

export interface IMigrationBatch extends Document {
  tenantId: string;
  sourceSystem: string;
  /** Declared date format of the uploaded files (MIG-01); required before dated rows validate or import. */
  dateFormat?: DateFormat;
  status: string; // 'uploading', 'analyzing', 'mapping', 'review', 'ready', 'running', 'completed', 'failed'
  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
  totalFiles: number;
  totalRecords: number;
  totalModules: number;
  progress: number;
  validationCursor?: mongoose.Types.ObjectId;
  processingToken?: string;
  processingExpiresAt?: Date;
  workerLock?: string;
  workerHeartbeat?: Date;
  summary: {
    customers?: number;
    vendors?: number;
    products?: number;
    salesInvoices?: number;
    purchases?: number;
    payments?: number;
    expenses?: number;
    accounts?: number;
    employees?: number;
    valid?: number;
    invalid?: number;
    duplicate?: number;
    migrated?: number;
    failed?: number;
    sourceRecords?: number;
    importableRecords?: number;
    ignoredRecords?: number;
    ignoredSheets?: Array<{
      name: string;
      rows: number;
      reason: "recognized_non_importable_sheet" | "unrecognized_sheet";
    }>;
    verification?: {
      sourceVsTarget?: Array<{
        entity: string;
        sourceCount: number;
        targetCount: number;
        actualTargetCount?: number;
        failedCount: number;
        orphanCount: number;
        status: "PASS" | "FAIL";
      }>;
      status?: "PASS" | "FAIL";
    };
  };
  errors?: any;
  warnings?: { message: string; code?: string }[];
}

const MigrationBatchSchema = new Schema<IMigrationBatch>(
  {
    tenantId: { type: String, required: true, index: true },
    sourceSystem: { type: String, required: true },
    dateFormat: { type: String, enum: [...DATE_FORMATS] },
    status: { type: String, default: "uploading" },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    totalFiles: { type: Number, default: 0 },
    totalRecords: { type: Number, default: 0 },
    totalModules: { type: Number, default: 0 },
    progress: { type: Number, default: 0 },
    validationCursor: { type: Schema.Types.ObjectId },
    processingToken: { type: String, default: null },
    processingExpiresAt: { type: Date, default: null },
    workerLock: { type: String, default: null },
    workerHeartbeat: { type: Date, default: null },
    summary: { type: Schema.Types.Mixed, default: {} },
    warnings: { type: Schema.Types.Mixed, default: [] },
  },
  { timestamps: true, suppressReservedKeysWarning: true }
);

// Registered via path() so Mongoose's Document["errors"] type does not conflict with Schema<IMigrationBatch>.
MigrationBatchSchema.path("errors", { type: Schema.Types.Mixed, default: [] });

MigrationBatchSchema.index({ tenantId: 1, createdAt: -1 });

const MigrationBatch: Model<IMigrationBatch> =
  (mongoose.models.MigrationBatch as Model<IMigrationBatch>) ||
  mongoose.model<IMigrationBatch>("MigrationBatch", MigrationBatchSchema);

export default MigrationBatch;
