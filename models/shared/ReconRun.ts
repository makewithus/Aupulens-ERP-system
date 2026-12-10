import mongoose, { Model, Schema } from "mongoose";

/**
 * §64.5/§64.7 `recon_runs` (INT-08): the stored result of one reconciliation of a Connect connection.
 *  - payout_closure: key = payout (settlement) id; its items sum to the payout and its clearing residual is 0.
 *  - bank_arrival: key = payout id; a bank line with the payout's UTR, or the only same-amount line within ±3 days.
 *  - provider_vs_ledger: key = IST day (YYYY-MM-DD); provider report = canonical events = posted journals, per object.
 * Re-running a check overwrites its row. Unique (tenantId, connectionId, check, key): the PRD's (…, payoutId) index
 * widened by `check` so one payout can hold its closure and arrival results. Written only by `lib/connect/recon.ts`.
 */
export const RECON_CHECKS = ["payout_closure", "bank_arrival", "provider_vs_ledger"] as const;
export type ReconCheck = (typeof RECON_CHECKS)[number];
export const RECON_STATUSES = ["pass", "open", "fail"] as const;
export type ReconStatus = (typeof RECON_STATUSES)[number];

export type ReconDiff = { objectId: string; type: string; issue: string; providerMinor?: number | null; canonicalMinor?: number | null; ledgerMinor?: number | null };
export type ReconTotal = { type: string; currency: string; providerMinor: number; canonicalMinor: number; ledgerMinor: number };

export interface IReconRun {
  tenantId: string;
  connectionId: mongoose.Types.ObjectId;
  check: ReconCheck;
  key: string;
  status: ReconStatus;
  currency: string | null;
  expectedMinor: number | null;
  matchedMinor: number | null;
  residualMinor: number | null;
  bankLineId: string | null;
  totals: ReconTotal[];
  diffs: ReconDiff[];
  runAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const ReconRunSchema = new Schema<IReconRun>(
  {
    tenantId: { type: String, required: true },
    connectionId: { type: Schema.Types.ObjectId, ref: "Connection", required: true },
    check: { type: String, enum: RECON_CHECKS, required: true },
    key: { type: String, required: true },
    status: { type: String, enum: RECON_STATUSES, required: true },
    currency: { type: String, default: null },
    expectedMinor: { type: Number, default: null },
    matchedMinor: { type: Number, default: null },
    residualMinor: { type: Number, default: null },
    bankLineId: { type: String, default: null },
    totals: [{ _id: false, type: { type: String }, currency: String, providerMinor: Number, canonicalMinor: Number, ledgerMinor: Number }],
    diffs: [{ _id: false, objectId: String, type: { type: String }, issue: String, providerMinor: Number, canonicalMinor: Number, ledgerMinor: Number }],
    runAt: { type: Date, required: true },
  },
  { timestamps: true, collection: "recon_runs" },
);

ReconRunSchema.index({ tenantId: 1, connectionId: 1, check: 1, key: 1 }, { unique: true });
ReconRunSchema.index({ tenantId: 1, connectionId: 1, status: 1, runAt: -1 });

const ReconRun: Model<IReconRun> = (mongoose.models.ReconRun as Model<IReconRun>) || mongoose.model<IReconRun>("ReconRun", ReconRunSchema);
export default ReconRun;
