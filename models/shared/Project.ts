import mongoose, { Schema, Document, Model } from "mongoose";
import {
  PROJECT_STATUS,
  PROJECT_STATUS_VALUES,
  type ProjectStatus,
} from "@/lib/constants/statuses";

export interface IProject extends Document {
  tenantId: string;
  name: string;
  description?: string;
  status: ProjectStatus;
  priority: "Low" | "Medium" | "High";
  progress: number; // 0-100
  ownerId?: mongoose.Types.ObjectId;
  members: mongoose.Types.ObjectId[];
  startDate?: Date;
  dueDate?: Date;
  contractType?: "fixed_fee" | "tm" | "milestone" | "internal" | "capex";
  customerPartyId?: mongoose.Types.ObjectId;
  projectCode?: string;
  dimensionCode?: string;
  dimensionId?: mongoose.Types.ObjectId;
  contractValueMinor?: number;
  budgetCostMinor?: number;
  eacCostMinor?: number;
  recognitionMethod?: "cost_to_cost" | "milestone" | "none";
  costToDateMinor?: number;
  billedToDateMinor?: number;
  recognisedRevenueMinor?: number;
  unbilledRevenueMinor?: number;
  deferredRevenueMinor?: number;
  onerousProvisionMinor?: number;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const ProjectSchema = new Schema<IProject>(
  {
    tenantId: { type: String, required: true, index: true },
    name: {
      type: String,
      required: [true, "Please provide a project name"],
      maxlength: [120, "Name cannot be more than 120 characters"],
    },
    description: {
      type: String,
      maxlength: [2000, "Description cannot be more than 2000 characters"],
    },
    status: {
      type: String,
      enum: PROJECT_STATUS_VALUES,
      default: PROJECT_STATUS.PLANNING,
    },
    priority: { type: String, enum: ["Low", "Medium", "High"], default: "Medium" },
    progress: { type: Number, default: 0, min: 0, max: 100 },
    ownerId: { type: Schema.Types.ObjectId, ref: "User" },
    members: [{ type: Schema.Types.ObjectId, ref: "User" }],
    startDate: { type: Date },
    dueDate: { type: Date },
    contractType: { type: String, enum: ["fixed_fee", "tm", "milestone", "internal", "capex"] },
    customerPartyId: { type: Schema.Types.ObjectId, ref: "Party", index: true },
    projectCode: { type: String, trim: true },
    dimensionCode: { type: String, trim: true, uppercase: true },
    dimensionId: { type: Schema.Types.ObjectId, ref: "Dimension" },
    contractValueMinor: { type: Number, default: 0, min: 0 },
    budgetCostMinor: { type: Number, default: 0, min: 0 },
    eacCostMinor: { type: Number, default: 0, min: 0 },
    recognitionMethod: { type: String, enum: ["cost_to_cost", "milestone", "none"], default: "none" },
    costToDateMinor: { type: Number, default: 0 },
    billedToDateMinor: { type: Number, default: 0 },
    recognisedRevenueMinor: { type: Number, default: 0 },
    unbilledRevenueMinor: { type: Number, default: 0 },
    deferredRevenueMinor: { type: Number, default: 0 },
    onerousProvisionMinor: { type: Number, default: 0 },
    createdBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);

ProjectSchema.index({ tenantId: 1, status: 1 });

const Project: Model<IProject> =
  (mongoose.models.Project as Model<IProject>) ||
  mongoose.model<IProject>("Project", ProjectSchema);

export default Project;
