import mongoose, { Schema, type Document, type Model } from "mongoose";

/**
 * PRA-01 (PRD §70.8.1, Tech Guide p. 70): per-tenant proactive agent schedule executed by the
 * worker dispatcher in the tenant's configured timezone (`Organization.settings.timezone`).
 */

export const AGENT_SCHEDULE_STATUSES = ["active", "paused", "error", "disabled"] as const;
export type AgentScheduleStatus = (typeof AGENT_SCHEDULE_STATUSES)[number];

export interface IAgentSchedule extends Document {
  tenantId: string;
  jobKey: string;
  agentId: string;
  label: string;
  cronExpr: string;
  timezone: string;
  enabled: boolean;
  status: AgentScheduleStatus;
  lastRunAt?: Date;
  nextRunAt: Date;
  retryCount: number;
  maxRetries: number;
  missedAlertSentAt?: Date;
  lastError?: string;
  lastResult?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

const AgentScheduleSchema = new Schema<IAgentSchedule>(
  {
    tenantId: { type: String, required: true, index: true },
    jobKey: { type: String, required: true },
    agentId: { type: String, required: true },
    label: { type: String, required: true },
    cronExpr: { type: String, required: true },
    timezone: { type: String, default: "Asia/Kolkata" },
    enabled: { type: Boolean, default: true },
    status: { type: String, enum: AGENT_SCHEDULE_STATUSES, default: "active" },
    lastRunAt: { type: Date },
    nextRunAt: { type: Date, required: true, index: true },
    retryCount: { type: Number, default: 0, min: 0 },
    maxRetries: { type: Number, default: 1, min: 0 },
    missedAlertSentAt: { type: Date },
    lastError: { type: String },
    lastResult: { type: Schema.Types.Mixed },
  },
  { collection: "agent_schedules", timestamps: true },
);

AgentScheduleSchema.index({ tenantId: 1, jobKey: 1 }, { unique: true });
AgentScheduleSchema.index({ enabled: 1, nextRunAt: 1 });

const AgentSchedule: Model<IAgentSchedule> =
  (mongoose.models.AgentSchedule as Model<IAgentSchedule>) ||
  mongoose.model<IAgentSchedule>("AgentSchedule", AgentScheduleSchema);

export default AgentSchedule;

