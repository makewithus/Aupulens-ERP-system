import mongoose, { Schema, type Document, type Model } from "mongoose";

export const PROJECT_TASK_STATES = ["todo", "in_progress", "review", "blocked", "done", "cancelled"] as const;
export type ProjectTaskState = (typeof PROJECT_TASK_STATES)[number];

export interface IProjectTask extends Document {
  tenantId: string;
  projectId: mongoose.Types.ObjectId;
  title: string;
  description?: string;
  parentTaskId?: mongoose.Types.ObjectId;
  dependsOnTaskIds: mongoose.Types.ObjectId[];
  assigneeUserId?: mongoose.Types.ObjectId;
  plannedHours: number;
  loggedHours: number;
  plannedStart?: Date;
  plannedEnd?: Date;
  actualEnd?: Date;
  percentDone: number;
  state: ProjectTaskState;
  createdAt: Date;
  updatedAt: Date;
}

const ProjectTaskSchema = new Schema<IProjectTask>(
  {
    tenantId: { type: String, required: true, index: true },
    projectId: { type: Schema.Types.ObjectId, ref: "Project", required: true, index: true },
    title: { type: String, required: true, trim: true },
    description: { type: String },
    parentTaskId: { type: Schema.Types.ObjectId, ref: "ProjectTask" },
    dependsOnTaskIds: [{ type: Schema.Types.ObjectId, ref: "ProjectTask" }],
    assigneeUserId: { type: Schema.Types.ObjectId, ref: "User" },
    plannedHours: { type: Number, default: 0, min: 0 },
    loggedHours: { type: Number, default: 0, min: 0 },
    plannedStart: { type: Date },
    plannedEnd: { type: Date },
    actualEnd: { type: Date },
    percentDone: { type: Number, default: 0, min: 0, max: 100 },
    state: { type: String, enum: PROJECT_TASK_STATES, default: "todo", index: true },
  },
  { timestamps: true },
);

ProjectTaskSchema.index({ tenantId: 1, projectId: 1, state: 1 });

const ProjectTask: Model<IProjectTask> =
  (mongoose.models.ProjectTask as Model<IProjectTask>) ||
  mongoose.model<IProjectTask>("ProjectTask", ProjectTaskSchema, "projects_tasks");

export default ProjectTask;

