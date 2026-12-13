import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * QA-05 (FTG pp. 6-7, CM03 p. 31 REL-07; D43): one row per legacy posted journal compared with the rule engine's
 * `preview()` of the same business event, in paise per account. Written only by lib/accounting/shadowDiff.ts.
 */
export const SHADOW_STATUSES = ["match", "diff", "error"] as const;
export type ShadowStatus = (typeof SHADOW_STATUSES)[number];

export interface IShadowDiff extends Document {
  tenantId: string;
  /** Business event type the legacy journal was replayed as (the flow). */
  flow: string;
  legacyEntryId: mongoose.Types.ObjectId;
  legacyNumber?: string;
  /** IST business day of the comparison (YYYY-MM-DD). */
  day: string;
  status: ShadowStatus;
  legacyDebitMinor: number;
  shadowDebitMinor: number;
  /** Per account: signed net (debit - credit) in paise; only accounts that differ. */
  diffs: Array<{ accountId: mongoose.Types.ObjectId; legacyMinor: number; shadowMinor: number; diffMinor: number }>;
  error?: { code: string; detail: string };
  explained?: { by: string; at: Date; reason: string };
  createdAt: Date;
  updatedAt: Date;
}

const ShadowDiffSchema = new Schema<IShadowDiff>(
  {
    tenantId: { type: String, required: true },
    flow: { type: String, required: true },
    legacyEntryId: { type: Schema.Types.ObjectId, ref: "JournalEntry", required: true },
    legacyNumber: { type: String },
    day: { type: String, required: true },
    status: { type: String, enum: SHADOW_STATUSES, required: true },
    legacyDebitMinor: { type: Number, required: true },
    shadowDebitMinor: { type: Number, required: true },
    diffs: {
      type: [{ accountId: { type: Schema.Types.ObjectId, ref: "Account" }, legacyMinor: Number, shadowMinor: Number, diffMinor: Number, _id: false }],
      default: [],
    },
    error: { type: new Schema({ code: String, detail: String }, { _id: false }), default: undefined },
    explained: { type: new Schema({ by: String, at: Date, reason: String }, { _id: false }), default: undefined },
  },
  { collection: "shadow_diffs", timestamps: true },
);

ShadowDiffSchema.index({ tenantId: 1, legacyEntryId: 1 }, { unique: true });
ShadowDiffSchema.index({ tenantId: 1, day: 1, flow: 1 });

const ShadowDiff: Model<IShadowDiff> =
  (mongoose.models.ShadowDiff as Model<IShadowDiff>) || mongoose.model<IShadowDiff>("ShadowDiff", ShadowDiffSchema);

export default ShadowDiff;
