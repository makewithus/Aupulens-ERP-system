import mongoose, { Schema, type Document, type Model } from "mongoose";

export const PROJECT_MILESTONE_STATES = ["planned", "due", "accepted", "billed", "paid"] as const;
export type ProjectMilestoneState = (typeof PROJECT_MILESTONE_STATES)[number];

export interface IProjectMilestone extends Document {
  tenantId: string;
  projectId: mongoose.Types.ObjectId;
  title: string;
  sequence: number;
  percentWeight: number;
  amountMinor: number;
  taxRate: number;
  dueDate?: Date;
  acceptedAt?: Date;
  acceptedBy?: string;
  salesInvoiceId?: mongoose.Types.ObjectId;
  state: ProjectMilestoneState;
  createdAt: Date;
  updatedAt: Date;
}

const ProjectMilestoneSchema = new Schema<IProjectMilestone>(
  {
    tenantId: { type: String, required: true, index: true },
    projectId: { type: Schema.Types.ObjectId, ref: "Project", required: true, index: true },
    title: { type: String, required: true, trim: true },
    sequence: { type: Number, required: true, min: 1 },
    percentWeight: { type: Number, default: 0, min: 0, max: 100 },
    amountMinor: { type: Number, required: true, min: 0 },
    taxRate: { type: Number, default: 18, min: 0 },
    dueDate: { type: Date },
    acceptedAt: { type: Date },
    acceptedBy: { type: String },
    salesInvoiceId: { type: Schema.Types.ObjectId, ref: "SalesInvoice" },
    state: { type: String, enum: PROJECT_MILESTONE_STATES, default: "planned", index: true },
  },
  { timestamps: true },
);

ProjectMilestoneSchema.index({ tenantId: 1, projectId: 1, sequence: 1 }, { unique: true });

const ProjectMilestone: Model<IProjectMilestone> =
  (mongoose.models.ProjectMilestone as Model<IProjectMilestone>) ||
  mongoose.model<IProjectMilestone>("ProjectMilestone", ProjectMilestoneSchema, "projects_milestones");

export default ProjectMilestone;

