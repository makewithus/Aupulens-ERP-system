import mongoose, { Schema, type Document, type Model } from "mongoose";

export interface IProjectSnapshot extends Document {
  tenantId: string;
  projectId: mongoose.Types.ObjectId;
  periodKey: string;
  asOf: Date;
  contractValueMinor: number;
  budgetCostMinor: number;
  eacCostMinor: number;
  costToDateMinor: number;
  pocPercent: number;
  earnedRevenueMinor: number;
  billedToDateMinor: number;
  previouslyRecognisedMinor: number;
  deltaRecognisedMinor: number;
  contractAssetMinor: number;
  contractLiabilityMinor: number;
  marginToDateMinor: number;
  onerousLossTotalMinor: number;
  onerousLossDeltaMinor: number;
  journalEntryId?: mongoose.Types.ObjectId;
  lossJournalEntryId?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const ProjectSnapshotSchema = new Schema<IProjectSnapshot>(
  {
    tenantId: { type: String, required: true, index: true },
    projectId: { type: Schema.Types.ObjectId, ref: "Project", required: true, index: true },
    periodKey: { type: String, required: true },
    asOf: { type: Date, required: true },
    contractValueMinor: { type: Number, required: true },
    budgetCostMinor: { type: Number, required: true },
    eacCostMinor: { type: Number, required: true },
    costToDateMinor: { type: Number, required: true },
    pocPercent: { type: Number, required: true },
    earnedRevenueMinor: { type: Number, required: true },
    billedToDateMinor: { type: Number, required: true },
    previouslyRecognisedMinor: { type: Number, required: true },
    deltaRecognisedMinor: { type: Number, required: true },
    contractAssetMinor: { type: Number, required: true },
    contractLiabilityMinor: { type: Number, required: true },
    marginToDateMinor: { type: Number, required: true },
    onerousLossTotalMinor: { type: Number, default: 0 },
    onerousLossDeltaMinor: { type: Number, default: 0 },
    journalEntryId: { type: Schema.Types.ObjectId, ref: "JournalEntry" },
    lossJournalEntryId: { type: Schema.Types.ObjectId, ref: "JournalEntry" },
  },
  { timestamps: true },
);

ProjectSnapshotSchema.index({ tenantId: 1, projectId: 1, periodKey: 1 }, { unique: true });

const ProjectSnapshot: Model<IProjectSnapshot> =
  (mongoose.models.ProjectSnapshot as Model<IProjectSnapshot>) ||
  mongoose.model<IProjectSnapshot>("ProjectSnapshot", ProjectSnapshotSchema, "projects_snapshots");

export default ProjectSnapshot;

