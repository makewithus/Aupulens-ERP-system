import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * §62.1.11 / FIN-E12: Auditor comments, PBC requests, and proposed adjusting journal suggestions
 * attached to a statement run. Proposed entries never post automatically; finance/admin reviews them.
 */

export const AUDITOR_NOTE_KINDS = ["comment", "pbc_request", "proposed_adjustment"] as const;
export type AuditorNoteKind = (typeof AUDITOR_NOTE_KINDS)[number];

export const AUDITOR_NOTE_STATUSES = ["open", "addressed", "accepted", "rejected"] as const;
export type AuditorNoteStatus = (typeof AUDITOR_NOTE_STATUSES)[number];

export interface IAuditorNote extends Document {
  tenantId: string;
  runId: mongoose.Types.ObjectId;
  lineId?: string;
  kind: AuditorNoteKind;
  comment: string;
  proposedAdjustment?: {
    description: string;
    fiscalYear?: string;
    lines: Array<{
      accountId: string;
      accountCode?: string;
      debitMinor: number;
      creditMinor: number;
      narration?: string;
    }>;
  };
  status: AuditorNoteStatus;
  createdBy: string;
  createdByRole: string;
  resolvedBy?: string;
  resolvedAt?: Date;
  resolutionNote?: string;
  createdAt: Date;
  updatedAt: Date;
}

const AuditorNoteSchema = new Schema<IAuditorNote>(
  {
    tenantId: { type: String, required: true, index: true },
    runId: { type: Schema.Types.ObjectId, ref: "StatementRun", required: true, index: true },
    lineId: { type: String },
    kind: { type: String, enum: AUDITOR_NOTE_KINDS, required: true, default: "comment" },
    comment: { type: String, required: true, trim: true, maxlength: 4000 },
    proposedAdjustment: {
      type: {
        description: { type: String, required: true },
        fiscalYear: String,
        lines: [
          {
            _id: false,
            accountId: { type: String, required: true },
            accountCode: String,
            debitMinor: { type: Number, required: true, min: 0 },
            creditMinor: { type: Number, required: true, min: 0 },
            narration: String,
          },
        ],
      },
      _id: false,
    },
    status: { type: String, enum: AUDITOR_NOTE_STATUSES, default: "open" },
    createdBy: { type: String, required: true },
    createdByRole: { type: String, required: true },
    resolvedBy: { type: String },
    resolvedAt: { type: Date },
    resolutionNote: { type: String },
  },
  { collection: "auditor_notes", timestamps: true },
);

AuditorNoteSchema.index({ tenantId: 1, runId: 1, createdAt: -1 });

const AuditorNote: Model<IAuditorNote> =
  (mongoose.models.AuditorNote as Model<IAuditorNote>) ||
  mongoose.model<IAuditorNote>("AuditorNote", AuditorNoteSchema);

export default AuditorNote;

