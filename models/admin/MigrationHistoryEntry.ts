import mongoose, { Model, Schema } from "mongoose";

/**
 * Immutable prior-period ledger history imported by Migration v2 (`history = Yes` / pre-cutover rows).
 * Kept separate from live `JournalEntry` and `ledger_balances` so opening balances never double-count.
 */
export interface IMigrationHistoryEntry {
  tenantId: string;
  projectId: mongoose.Types.ObjectId;
  cutoverDate: string; // YYYY-MM-DD
  voucherNo: string;
  date: string; // YYYY-MM-DD
  accountId: mongoose.Types.ObjectId;
  partyId?: mongoose.Types.ObjectId | null;
  debitMinor: number;
  creditMinor: number;
  narration?: string;
  createdAt: Date;
}

const MigrationHistoryEntrySchema = new Schema<IMigrationHistoryEntry>(
  {
    tenantId: { type: String, required: true, immutable: true },
    projectId: { type: Schema.Types.ObjectId, ref: "MigrationProject", required: true, immutable: true },
    cutoverDate: { type: String, required: true, immutable: true },
    voucherNo: { type: String, required: true, trim: true, immutable: true },
    date: { type: String, required: true, immutable: true },
    accountId: { type: Schema.Types.ObjectId, ref: "Account", required: true, immutable: true },
    partyId: { type: Schema.Types.ObjectId, default: null, immutable: true },
    debitMinor: { type: Number, required: true, default: 0, immutable: true },
    creditMinor: { type: Number, required: true, default: 0, immutable: true },
    narration: { type: String, default: "", immutable: true },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: "migration_history_entries" },
);

MigrationHistoryEntrySchema.index({ tenantId: 1, date: 1, accountId: 1 });
MigrationHistoryEntrySchema.index({ tenantId: 1, projectId: 1 });

for (const op of ["updateOne", "updateMany", "findOneAndUpdate"] as const) {
  MigrationHistoryEntrySchema.pre(op, function () {
    throw new Error("Migration history entries are read-only and cannot be edited.");
  });
}

const MigrationHistoryEntry: Model<IMigrationHistoryEntry> =
  (mongoose.models.MigrationHistoryEntry as Model<IMigrationHistoryEntry>) ||
  mongoose.model<IMigrationHistoryEntry>("MigrationHistoryEntry", MigrationHistoryEntrySchema);

export default MigrationHistoryEntry;

